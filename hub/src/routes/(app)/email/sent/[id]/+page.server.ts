import { error, redirect } from '@sveltejs/kit';
import { isExec } from '$lib/perm';
import { first } from '$lib/server/db';
import { businessOnly, id } from '$lib/server/form';
import type { PageServerLoad } from './$types';

type LogRow = { id: number; to_email: string; subject: string; kind: string; status: string; error: string; created_at: string; html: string; bcc: string };

/** Makes every link in a saved email open in a new tab. */
const withBase = (html: string) =>
	html.includes('<head>') ? html.replace('<head>', '<head><base target="_blank">') : html.replace('<html>', '<html><head><base target="_blank"></head>');

/** One email from the Sent folder. Manual emails open directly in their thread while keeping the Sent sidebar; automatic Hub emails render here. */
export const load: PageServerLoad = async ({ params, url, locals: { env, viewer } }) => {
	businessOnly(viewer);
	const emailId = /^[0-9]+$/.test(params.id) ? id(params.id) : null;
	const r = emailId ? await first<LogRow>(env.DB, "SELECT * FROM email_log WHERE id = ? AND kind != 'login'", emailId) : null;
	if (!r || (!isExec(viewer) && r.kind !== 'inbox')) error(404, 'Not found');
	const linked =
		r.kind === 'inbox'
			? await first<{ thread_id: number }>(
					env.DB,
					`SELECT COALESCE(t.merged_into, m.thread_id) AS thread_id
					 FROM inbox_messages m
					 JOIN inbox_threads t ON t.id = m.thread_id
					 WHERE m.direction = 'out' AND m.subject = ?
					 ORDER BY abs(julianday(m.created_at) - julianday(?)) ASC, m.id DESC
					 LIMIT 1`,
					r.subject,
					r.created_at
				)
			: null;
	if (linked?.thread_id) {
		const paramsOut = new URLSearchParams({ show: 'sent', sent: String(r.id) });
		if (url.searchParams.get('auto') === '1') paramsOut.set('auto', '1');
		const q = url.searchParams.get('q')?.trim();
		if (q) paramsOut.set('q', q);
		redirect(307, `/email/${linked.thread_id}?${paramsOut}`);
	}
	return {
		title: r.subject,
		active: 'inbox' as const,
		threadId: null as number | null,
		email: { id: r.id, subject: r.subject, to: r.bcc ? r.bcc.split(', ').join(', ') : r.to_email, kind: r.kind, status: r.status, error: r.error, created_at: r.created_at, html: r.html ? withBase(r.html) : '' }
	};
};
