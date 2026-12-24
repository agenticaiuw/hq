import { error, json, redirect } from '@sveltejs/kit';
import { isDate } from '$lib/dates';
import { isExec } from '$lib/perm';
import { list, readForm, str } from '$lib/server/form';
import { notifyAssigned } from '$lib/server/reminders';
import { assignmentIds, createTasks } from '$lib/server/tasks';
import { ALL_LEADS_PATH, allLeadsRoster, onAllLeads } from '$lib/server/teams';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals: { env, viewer: v } }) => {
	if (!(await onAllLeads(env.DB, v))) error(404, 'Not found');
	const wantsJson = request.headers.get('accept')?.includes('application/json');
	const form = await readForm(request);
	const back = `${ALL_LEADS_PATH}?tab=tasks`;
	const bad = (code: string) => (wantsJson ? json({ error: code }, { status: 400 }) : redirect(303, `${back}&error=${code}`));

	const details = str(form.details, 10000);
	const rawTitles = list(form.title).map((s) => s.slice(0, 200));
	const rawDues = list(form.due).length ? list(form.due) : list(form.due_date);
	const fallbackDue = rawDues[0] ?? '';
	const rows = rawTitles.map((title, i) => ({ title, due: rawDues[i] || fallbackDue })).filter((r) => r.title);
	if (!rows.length) return bad('missing');
	if (rows.some((r) => !isDate(r.due))) return bad('date');

	const roster = await allLeadsRoster(env.DB);
	const eligibleIds = roster.map((m) => m.id);
	let assignees: number[];
	if (isExec(v)) {
		const picked = assignmentIds(form, 'person', eligibleIds);
		if (!picked) return bad('selection');
		assignees = picked.length ? picked : [v.id];
	} else {
		assignees = [v.id];
	}

	const createdIds: number[] = [];
	for (const r of rows) {
		const res = await createTasks(env, v, {
			title: r.title,
			details,
			assignees,
			due: r.due,
			teamId: null,
			meetingId: null,
			allLeads: true
		});
		if ('error' in res) return bad(res.error);
		createdIds.push(...res.ids);
		await notifyAssigned(env, v, res.ids).catch(() => {});
	}

	const firstId = createdIds[0];
	if (wantsJson) {
		return json({ ok: true, id: firstId, ids: createdIds, title: rows[0].title, due_date: rows[0].due, href: `/tasks/${firstId}` });
	}
	redirect(303, `${back}&ok=created`);
};
