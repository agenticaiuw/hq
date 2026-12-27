import { error, redirect } from '@sveltejs/kit';
import { clubTime, isDate, isTime } from '$lib/dates';
import { first, run } from '$lib/server/db';
import { businessOnly, id, readForm, str } from '$lib/server/form';
import {
	addressList, cancelScheduled, frameHtml, isForward, pickedFiles, pickedInlineImages, recipientsOk,
	REPLY_FILES_LIMIT, replyTargets, scheduledIn, scheduleMessage, sendMessage, splitQuote,
	threadById, threadMessages, unreadCount, type SendInput
} from '$lib/server/inbox';
import { tooBig } from '$lib/server/meetings';
import type { Env, Viewer } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

const threadId = (param: string) => (/^[0-9]+$/.test(param) ? id(param) : null);
const sentPrefix = (url: URL) => (url.searchParams.get('show') !== 'sent' ? '' : url.searchParams.get('auto') === '1' ? 'show=sent&auto=1&' : 'show=sent&');

export const load: PageServerLoad = async ({ params, url, locals: { env, viewer } }) => {
	businessOnly(viewer);
	const tid = threadId(params.id);
	const thread = tid ? await threadById(env.DB, tid) : null;
	if (!thread) error(404, 'Not found');
	if (thread.id !== tid) redirect(307, `/email/${thread.id}${url.search}`);
	if (thread.unread) await run(env.DB, 'UPDATE inbox_threads SET unread = 0 WHERE id = ?', thread.id);
	const [messages, unread, scheduled] = await Promise.all([threadMessages(env.DB, thread.id), unreadCount(env.DB), scheduledIn(env.DB, thread.id)]);
	const domain = env.MAIL_FROM.split('@')[1];
	return {
		title: thread.subject,
		active: 'inbox' as const,
		from: env.MAIL_FROM,
		thread,
		unread,
		scheduled,
		messages: messages.map(({ html, text, ...m }) => {
			const forward = isForward(m.subject);
			const split = forward ? { text, quote: '' } : splitQuote(text);
			return { ...m, text: split.text, quote: split.quote, forward, frame: html ? frameHtml(html, m.files) : '', reply: replyTargets([m], domain), files: m.files.filter((f) => !f.inline) };
		})
	};
};

async function readCompose(request: Request, back: string, env: Env, tid: number, showPart = '') {
	const errUrl = (code: string) => `${back}?${showPart}error=${code}#reply`;
	if (tooBig(request, REPLY_FILES_LIMIT)) redirect(303, errUrl('inbox-files'));
	const form = await readForm(request);
	const mode = form.mode === 'forward' ? 'forward' : 'reply';
	const [to, cc, bcc] = [addressList(str(form.to, 2000)), addressList(str(form.cc, 2000)), addressList(str(form.bcc, 20_000))];
	const [subject, text, html] = [str(form.subject, 500), str(form.text, 50_000), str(form.html, 120_000)];
	if (!to || !cc || !bcc) redirect(303, errUrl('inbox-address'));
	const ccOnly = cc.filter((e) => !to.includes(e));
	const sameBccOf = typeof form.same_bcc_of === 'string' && /^[0-9]+$/.test(form.same_bcc_of) ? Number(form.same_bcc_of) : null;
	const orig = sameBccOf ? await first<{ bcc_emails: string }>(env.DB, 'SELECT bcc_emails FROM inbox_messages WHERE id = ? AND thread_id = ?', sameBccOf, tid) : null;
	const copiedBcc = orig?.bcc_emails ? orig.bcc_emails.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
	const bccOnly = [...new Set([...bcc, ...copiedBcc])].filter((e) => !to.includes(e) && !ccOnly.includes(e));
	if (!recipientsOk(to, ccOnly, bccOnly)) redirect(303, errUrl('inbox-address'));
	const files = await pickedFiles(form.file);
	if (!files) redirect(303, errUrl('inbox-files'));
	const inlineImages = await pickedInlineImages(form.inline_image, form.inline_cid, REPLY_FILES_LIMIT - files.reduce((n, f) => n + f.bytes.byteLength, 0));
	if (!inlineImages) redirect(303, errUrl('inbox-files'));
	if (!text && !inlineImages.length && mode === 'reply') redirect(303, errUrl('inbox-empty'));
	const of = typeof form.of === 'string' && /^[0-9]+$/.test(form.of) ? Number(form.of) : null;
	const input: SendInput = { mode, of, to, cc: ccOnly, bcc: bccOnly, ...(subject ? { subject } : {}), text: text || (inlineImages.length ? '[Image]' : ''), html, files, inlineImages };
	return { form, input };
}

async function resolveTid(params: { id: string }, locals: { env: Env; viewer: Viewer }, requireFound = true) {
	businessOnly(locals.viewer);
	const tid = (await threadById(locals.env.DB, threadId(params.id) ?? 0))?.id;
	if (requireFound && !tid) error(404, 'Not found');
	return tid;
}

export const actions: Actions = {
	send: async ({ params, request, url, locals }) => {
		const tid = (await resolveTid(params, locals))!;
		const showPart = sentPrefix(url), back = `/email/${tid}`;
		const { form, input } = await readCompose(request, back, locals.env, tid, showPart);
		const sent = await sendMessage(locals.env, locals.viewer.id, tid, input, locals.env.TIMEZONE);
		const ok = input.mode === 'forward' ? 'inbox-forwarded' : 'inbox-sent';
		if (sent.ok && form.done === 'on') {
			await run(locals.env.DB, "UPDATE inbox_threads SET status = 'done' WHERE id = ?", tid);
			redirect(303, showPart ? `${back}?${showPart}ok=${ok}-done#end` : `/email?ok=${ok}-done`);
		}
		redirect(303, `${back}?${showPart}${sent.ok ? `ok=${ok}` : sent.deliveredCount ? 'error=inbox-partial' : 'error=inbox-failed'}#${sent.ok || sent.deliveredCount ? 'end' : 'reply'}`);
	},
	schedule: async ({ params, request, url, locals }) => {
		const tid = (await resolveTid(params, locals))!;
		const showPart = sentPrefix(url), back = `/email/${tid}`;
		const { form, input } = await readCompose(request, back, locals.env, tid, showPart);
		const [date, time] = str(form.send_at, 20).split('T');
		const at = isDate(date) && isTime(time) ? clubTime(date, time, locals.env.TIMEZONE) : NaN;
		if (!(at > Date.now() + 60_000 && at < Date.now() + 366 * 86_400_000)) redirect(303, `${back}?${showPart}error=inbox-when#reply`);
		await scheduleMessage(locals.env, locals.viewer.id, tid, input, at);
		if (form.done === 'on') {
			await run(locals.env.DB, "UPDATE inbox_threads SET status = 'done' WHERE id = ?", tid);
			redirect(303, showPart ? `${back}?${showPart}ok=inbox-scheduled-done#end` : '/email?ok=inbox-scheduled-done');
		}
		redirect(303, `${back}?${showPart}ok=inbox-scheduled#end`);
	},
	cancel: async ({ params, request, url, locals }) => {
		const tid = (await resolveTid(params, locals))!;
		const showPart = sentPrefix(url), form = await readForm(request);
		const sid = typeof form.scheduled === 'string' && /^[0-9]+$/.test(form.scheduled) ? Number(form.scheduled) : 0;
		const { deletedThread } = await cancelScheduled(locals.env, tid, sid);
		redirect(303, deletedThread ? `/email?${showPart}ok=inbox-canceled` : `/email/${tid}?${showPart}ok=inbox-canceled`);
	},
	done: async ({ params, url, locals }) => {
		const tid = await resolveTid(params, locals, false);
		if (tid) await run(locals.env.DB, "UPDATE inbox_threads SET status = 'done' WHERE id = ?", tid);
		const showPart = sentPrefix(url);
		redirect(303, showPart && tid ? `/email/${tid}?${showPart}ok=inbox-done` : '/email?ok=inbox-done');
	},
	reopen: async ({ params, url, locals }) => {
		const tid = await resolveTid(params, locals, false);
		if (tid) await run(locals.env.DB, "UPDATE inbox_threads SET status = 'open' WHERE id = ?", tid);
		redirect(303, `/email/${tid}?${sentPrefix(url)}ok=reopened`);
	},
	unread: async ({ params, locals }) => {
		const tid = await resolveTid(params, locals, false);
		if (tid) await run(locals.env.DB, 'UPDATE inbox_threads SET unread = 1 WHERE id = ?', tid);
		redirect(303, '/email');
	}
};
