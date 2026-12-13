import { redirect } from '@sveltejs/kit';
import { safeRedirect } from '$lib/server/auth';
import { all } from '$lib/server/db';
import { inviteEmail, testEmail } from '$lib/server/emails';
import { id as parseId, list, readForm, str } from '$lib/server/form';
import { groupStatus } from '$lib/server/google-group';
import { sendMail, sendMails, type Mail } from '$lib/server/mail';
import { businessOnly, execOnly } from '$lib/server/form';
import { runDailyReminders, sendExecDigest } from '$lib/server/reminders';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, locals: { env } }) => ({
	title: 'Email',
	active: 'inbox' as const,
	sending: url.searchParams.get('show') === 'sent' ? { dev: !!env.DEV_MODE, configured: !!env.EMAIL, google: await groupStatus(env) } : null
});

export const actions: Actions = {
	bulk: async ({ request, locals: { env, viewer } }) => {
		businessOnly(viewer);
		const form = await readForm(request);
		const op = str(form.op, 20);
		const back = str(form.back, 300) || '/email';
		const ids = [...new Set(list(form.id).map((v) => parseId(v)).filter((n): n is number => n !== null))];
		const sqlMap: Record<string, string> = {
			done: "UPDATE inbox_threads SET status = 'done', unread = 0 WHERE id IN",
			open: "UPDATE inbox_threads SET status = 'open' WHERE id IN",
			read: 'UPDATE inbox_threads SET unread = 0 WHERE id IN',
			unread: 'UPDATE inbox_threads SET unread = 1 WHERE id IN'
		};
		if (ids.length && sqlMap[op]) {
			const stmts = [];
			for (let i = 0; i < ids.length; i += 80) {
				const part = ids.slice(i, i + 80);
				stmts.push(env.DB.prepare(`${sqlMap[op]} (${part.map(() => '?').join(', ')})`).bind(...part));
			}
			await env.DB.batch(stmts);
		}
		if (request.headers.get('accept')?.includes('application/json')) return { ok: true, count: ids.length };
		redirect(303, safeRedirect(back, '/email'));
	},
	digest: async ({ locals: { env, viewer } }) => {
		execOnly(viewer);
		await sendExecDigest(env);
		redirect(303, '/email?show=sent&ok=digest');
	},
	invite: async ({ locals: { env, viewer } }) => {
		execOnly(viewer);
		const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
		const rows = await all<{ id: number; name: string; email: string }>(
			env.DB,
			`SELECT id, name, email FROM members WHERE active = 1
			 AND lower(email) NOT IN (SELECT lower(to_email) FROM email_log WHERE kind = 'invite' AND status != 'failed' AND created_at > ?)
			 ORDER BY name COLLATE NOCASE`,
			since
		);
		const mails: Mail[] = rows.map((m) => ({ to: { name: m.name, email: m.email }, kind: 'invite', ...inviteEmail(m, env.APP_URL) }));
		await sendMails(env, mails);
		redirect(303, '/email?show=sent&ok=invited');
	},
	run: async ({ locals: { env, viewer } }) => {
		execOnly(viewer);
		await runDailyReminders(env);
		redirect(303, '/email?show=sent&ok=reminders');
	},
	test: async ({ locals: { env, viewer: v } }) => {
		execOnly(v);
		await sendMail(env, { to: { name: v.name, email: v.email }, kind: 'test', ...testEmail(v.name, env.APP_URL) });
		redirect(303, '/email?show=sent&ok=test');
	}
};
