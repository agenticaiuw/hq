import { redirect } from '@sveltejs/kit';
import { clubTime, isDate, isTime } from '$lib/dates';
import { first } from '$lib/server/db';
import { businessOnly, readForm, str, withNotice } from '$lib/server/form';
import { activeMemberEmails, addressList, pickedFiles, pickedInlineImages, recipientsOk, REPLY_FILES_LIMIT, scheduleNewMessage, sendNewMessage, studentAudienceEmails } from '$lib/server/inbox';
import { tooBig } from '$lib/server/meetings';
import type { Env } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

const backUrl = (url: URL) => {
	const show = url.searchParams.get('show');
	return show === 'done' || show === 'sent' ? `/email/new?show=${show}` : '/email/new';
};

/** Compose a new email from the club's shared address in the Inbox reading pane. */
export const load: PageServerLoad = async ({ url, locals: { env, viewer } }) => {
	businessOnly(viewer);
	const exclude = (env.MAIL_FROM ?? '').trim().toLowerCase();
	const [mRow, sRow] = await Promise.all([
		first<{ n: number }>(env.DB, "SELECT COUNT(DISTINCT lower(trim(email))) AS n FROM members WHERE active = 1 AND trim(email) != '' AND lower(trim(email)) != ?", exclude).catch(() => ({ n: 0 })),
		first<{ n: number }>(
			env.DB,
			`SELECT COUNT(*) AS n FROM (
				SELECT lower(trim(email)) AS email FROM members WHERE active = 1 AND trim(email) != '' AND lower(trim(email)) != ?1
				UNION
				SELECT lower(trim(email)) AS email FROM newsletter WHERE trim(email) != '' AND lower(trim(email)) != ?1 AND NOT (lower(sources) LIKE '%forward%' AND lower(sources) NOT LIKE '%;%')
			)`,
			exclude
		).catch(() => ({ n: 0 }))
	]);
	return {
		title: 'New email',
		active: 'inbox' as const,
		dev: !!env.DEV_MODE,
		configured: !!env.EMAIL,
		memberCount: Number(mRow?.n ?? 0),
		studentCount: Number(sRow?.n ?? 0),
		initialTo: url.searchParams.get('to')?.trim().slice(0, 2000) ?? '',
		initialSubject: url.searchParams.get('subject')?.trim().slice(0, 500) ?? ''
	};
};

/** Reads and validates a new email form, redirecting back with an error notice if anything is off. */
async function readNewCompose(request: Request, back: string, env: Env) {
	if (tooBig(request, REPLY_FILES_LIMIT)) redirect(303, withNotice(back, 'error', 'inbox-files'));
	const form = await readForm(request);
	const to = addressList(str(form.to, 2000));
	const cc = addressList(str(form.cc, 2000));
	const bcc = addressList(str(form.bcc, 20_000));
	const audienceRaw = str(form.audience, 20);
	const audience = audienceRaw === 'students' ? 'students' : audienceRaw === 'members' || str(form.all_members, 10) === '1' ? 'members' : '';
	const subject = str(form.subject, 500);
	const text = str(form.text, 50_000);
	const html = str(form.html, 120_000);
	if (!to || !cc || !bcc) redirect(303, withNotice(back, 'error', 'inbox-address'));
	const ccOnly = cc.filter((e) => !to.includes(e));
	const groupBcc =
		audience === 'students'
			? await studentAudienceEmails(env.DB, env.MAIL_FROM)
			: audience === 'members'
				? await activeMemberEmails(env.DB, env.MAIL_FROM)
				: [];
	const bccOnly = [...new Set([...bcc, ...groupBcc])].filter((e) => !to.includes(e) && !ccOnly.includes(e));
	if (!recipientsOk(to, ccOnly, bccOnly)) redirect(303, withNotice(back, 'error', 'inbox-address'));
	if (!subject) redirect(303, withNotice(back, 'error', 'inbox-subject'));
	if (!text) redirect(303, withNotice(back, 'error', 'inbox-message'));
	const files = await pickedFiles(form.file);
	if (!files) redirect(303, withNotice(back, 'error', 'inbox-files'));
	const usedBytes = files.reduce((n, f) => n + f.bytes.byteLength, 0);
	const inlineImages = await pickedInlineImages(form.inline_image, form.inline_cid, REPLY_FILES_LIMIT - usedBytes);
	if (!inlineImages) redirect(303, withNotice(back, 'error', 'inbox-files'));
	return { form, subject, input: { to, cc: ccOnly, bcc: bccOnly, text, html, files, inlineImages } };
}

export const actions: Actions = {
	send: async ({ request, url, locals: { env, viewer } }) => {
		businessOnly(viewer);
		const back = backUrl(url);
		const { subject, input } = await readNewCompose(request, back, env);
		const sent = await sendNewMessage(env, viewer.id, subject, input, env.TIMEZONE);
		if (!sent.threadId) redirect(303, withNotice(back, 'error', 'inbox-email-failed'));
		redirect(303, `/email/${sent.threadId}?show=sent&${sent.ok ? 'ok=inbox-email-sent' : sent.deliveredCount ? 'error=inbox-partial' : 'error=inbox-email-failed'}#end`);
	},

	/** Outlook's Schedule send: kept until the time picked (club time), then the cron sends it. */
	schedule: async ({ request, url, locals: { env, viewer } }) => {
		businessOnly(viewer);
		const back = backUrl(url);
		const { form, subject, input } = await readNewCompose(request, back, env);
		const [date, time] = str(form.send_at, 20).split('T');
		const at = isDate(date) && isTime(time) ? clubTime(date, time, env.TIMEZONE) : NaN;
		if (!(at > Date.now() + 60_000 && at < Date.now() + 366 * 86_400_000)) redirect(303, withNotice(back, 'error', 'inbox-when'));
		const threadId = await scheduleNewMessage(env, viewer.id, subject, input, at);
		redirect(303, `/email/${threadId}?ok=inbox-scheduled#end`);
	}
};
