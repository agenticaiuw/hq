import { readSurveyResponse } from '$lib/server/teams';
import { error, redirect } from '@sveltejs/kit';
import { boardLog, boardTaskHref, boardTasks } from '$lib/server/tasks';
import { isDate, isTime, todayIn } from '$lib/dates';
import { activeMembers, all, first, groupStats, logTask, nowIso, roster, run, TASK_ON_TEAM, TASK_SELECT, TASK_VISIBLE, taskById, teams, teamsByMember, visible } from '$lib/server/db';
import { safeRedirect } from '$lib/server/auth';
import { id, list, readForm, str } from '$lib/server/form';
import { canAssign, canCompleteTask, canManageTask, canSeeTask, isExec } from '$lib/perm';
import { notifyAssigned } from '$lib/server/reminders';
import { createTasks, readReminders, readRepeat } from '$lib/server/tasks';
import { foldDaily } from '$lib/tasks';
import type { TaskRow } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, locals: { env, viewer: v } }) => {
	const today = todayIn(env.TIMEZONE);
	const status = url.searchParams.get('status') ?? 'open';
	const assignee = id(url.searchParams.get('assignee'));
	const team = id(url.searchParams.get('team'));
	const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);

	const exec = isExec(v);
	const where = [visible(v, TASK_VISIBLE)];
	const params: (string | number)[] = [v.id];
	const bind = (value: string | number) => `?${params.push(value)}`;
	if (status === 'open') where.push("t.status = 'open'");
	else if (status === 'overdue') where.push(`t.status = 'open' AND t.due_date < ${bind(today)}`);
	else if (status === 'done') where.push("t.status = 'done'");
	else if (status === 'dropped') where.push("t.status = 'dropped'");
	if (assignee) where.push(`t.assignee_id = ${bind(assignee)}`);
	if (team) where.push(TASK_ON_TEAM(params.push(team)));
	if (q) where.push(`(t.title LIKE ${bind(`%${q}%`)} OR t.details LIKE ?${params.length})`);
	const order = status === 'done' || status === 'dropped' ? 't.completed_at DESC, t.updated_at DESC' : 't.due_date, t.id';

	const [tasks, people, teamList, sharedTasks] = await Promise.all([
		all<TaskRow>(env.DB, `${TASK_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 300`, ...params),
		activeMembers(env.DB),
		teams(env.DB),
		boardTasks(env.DB, v.id, { team, assignee, status, q, today, excludeExec: !exec })
	]);
	const visibleTeams = exec ? teamList : teamList.filter((t) => t.kind !== 'exec');
	return {
		title: 'Tasks',
		active: 'tasks' as const,
		today,
		status,
		assignee,
		team,
		q,
		// One row per person's daily task, however many days of it are open.
		tasks: foldDaily(tasks),
		groups: await groupStats(env.DB, tasks),
		people: exec ? roster(people) : roster(people).map(({ id, name }) => ({ id, name, email: '' })),
		teamList: visibleTeams.map(({ id, name }) => ({ id, name })),
		sharedTasks
	};
};

export const actions: Actions = {
	create: async ({ request, locals: { env, viewer: v } }) => {
		const form = await readForm(request);
		const survey = form.survey === 'club-needs';
		const response = id(form.needs_response);
		if (response && !(await readSurveyResponse(env.DB,v,response))) error(404, 'Response not found');
		const assignees = list(form.assignee).map(Number).filter((n) => Number.isInteger(n) && n > 0);
		// Explicit Team dropdown (`task_team`) takes priority; falls back to team chips ticked in PeoplePicker.
		const explicitTeamRaw = str(form.task_team);
		const explicitNone = explicitTeamRaw === 'none';
		const explicitTeamId = explicitNone ? null : id(explicitTeamRaw);
		const picked = [...new Set(list(form.team).map(Number))].filter((n) => Number.isInteger(n) && n > 0);
		// A lead who ticked people one by one files them under a team they lead.
		const led = isExec(v) ? [] : [...v.leadOf];
		const teamsOf = !isExec(v) || picked.length > 1 ? await teamsByMember(env.DB) : new Map<number, number[]>();
		if (!isExec(v) && canAssign(v) && assignees.some(a => a !== v.id && !led.some(t => teamsOf.get(a)?.includes(t)))) {
			redirect(303, '/tasks/new?error=forbidden');
		}
		const on = (a: number) => (t: number) => teamsOf.get(a)?.includes(t) ?? false;
		// One task per line that has a title, each with its own due date and optional time.
		const dues = list(form.due_date);
		const times = list(form.due_time);
		const rows = list(form.title)
			.map((title, i) => ({ title: title.slice(0, 200), due: dues[i] ?? '', time: isTime(times[i]) ? times[i] : '' }))
			.filter((r) => r.title);
		if (!rows.length) redirect(303, '/tasks/new?error=missing');
		if (rows.some((r) => !isDate(r.due))) redirect(303, '/tasks/new?error=date');
		if (!survey && str(form.unassigned_team) === '1') {
			const teamId = picked[0] ?? null;
			if (!teamId || (!isExec(v) && !v.teamIds.has(teamId)) || !(await first(env.DB, 'SELECT 1 FROM teams WHERE id = ? AND archived = 0', teamId))) {
				redirect(303, '/tasks/new?error=forbidden');
			}
			const details = str(form.details, 10_000);
			const created: string[] = [];
			for (const row of rows) {
				const taskId = crypto.randomUUID();
				await env.DB.batch([
					env.DB
						.prepare('INSERT INTO board_tasks (id, team_id, created_by, title, details, due_date, status) VALUES (?, ?, ?, ?, ?, ?, ?)')
						.bind(taskId, teamId, v.id, row.title, details, row.due, 'open'),
					boardLog(env.DB, taskId, v.id, 'created')
				]);
				created.push(taskId);
			}
			redirect(303, created.length === 1 ? `${boardTaskHref(created[0])}?ok=created` : `/teams/${teamId}?tab=tasks&ok=created`);
		}
		const reminders = readReminders(form);
		const ids: number[] = [];
		for (const row of rows) {
			const result = await createTasks(env, v, {
				title: row.title,
				details: str(form.details, 10_000),
				assignees: canAssign(v) ? assignees : [v.id],
				due: row.due,
				dueTime: row.time,
				teamId: explicitNone ? null : explicitTeamId ?? picked[0] ?? null,
				teamOf: explicitNone
					? () => null
					: explicitTeamId
						? () => explicitTeamId
						: (a) => isExec(v) ? picked.find(on(a)) ?? picked[0] ?? null : picked.find(on(a)) ?? (a === v.id ? null : led.find(on(a)) ?? null),
				survey, response,
				meetingId: null,
				urgent: str(form.urgent) === '1',
				reminders,
				...readRepeat(form, row.due)
			});
			if ('error' in result) redirect(303, ids.length ? '/tasks?error=partial' : `/tasks/new?error=${result.error}`);
			ids.push(...result.ids);
		}
		// Each person gets one email listing all of their new tasks.
		await notifyAssigned(env, v, ids);
		if (rows.length > 1) {
			const people = [...new Set(canAssign(v) ? assignees : [v.id])];
			redirect(303, people.length === 1 ? `/tasks?assignee=${people[0]}&ok=tasks-created` : '/tasks?ok=tasks-created');
		}
		if (ids.length === 1) redirect(303, `/tasks/${ids[0]}?ok=created`);
		const own = await first<{ id: number }>(env.DB, 'SELECT id FROM tasks WHERE id IN (SELECT value FROM json_each(?)) AND assignee_id = ?', JSON.stringify(ids), v.id);
		redirect(303, own ? `/tasks/${own.id}?ok=assigned` : `/tasks/${ids[0]}?all=1&ok=assigned`);
	},
	bulk: async ({ request, locals: { env, viewer: v } }) => {
		const form = await readForm(request);
		const op = str(form.op, 20), back = str(form.back, 300) || '/', due = str(form.due_date, 20);
		const ids = [...new Set(list(form.id).map((x) => id(x)).filter((n): n is number => n !== null))];
		let count = 0;
		const now = nowIso();
		for (const taskId of ids) {
			const task = await taskById(env.DB, taskId);
			if (!task) continue;
			if (op === 'done' && canCompleteTask(v, task) && task.status !== 'done') {
				await env.DB.batch([
					env.DB.prepare("UPDATE tasks SET status = 'done', board_in_progress = 0, completed_at = ?, updated_at = ? WHERE id = ?").bind(now, now, task.id),
					logTask(env.DB, task.id, v.id, 'done', '')
				]);
				count++;
			} else if (op === 'open' && canCompleteTask(v, task) && task.status !== 'open') {
				await env.DB.batch([
					env.DB.prepare("UPDATE tasks SET status = 'open', completed_at = NULL, updated_at = ? WHERE id = ?").bind(now, task.id),
					logTask(env.DB, task.id, v.id, 'reopened', '')
				]);
				count++;
			} else if (op === 'in_progress' && canCompleteTask(v, task) && task.status === 'open') {
				await env.DB.batch([
					env.DB.prepare('UPDATE tasks SET board_in_progress = 1, updated_at = ? WHERE id = ?').bind(now, task.id),
					logTask(env.DB, task.id, v.id, 'progress', '')
				]);
				count++;
			} else if (op === 'drop' && canManageTask(v, task) && task.status !== 'dropped') {
				await env.DB.batch([
					env.DB.prepare("UPDATE tasks SET status = 'dropped', board_in_progress = 0, updated_at = ? WHERE id = ?").bind(now, task.id),
					logTask(env.DB, task.id, v.id, 'dropped', '')
				]);
				count++;
			} else if (op === 'due' && isDate(due) && canManageTask(v, task) && task.due_date !== due) {
				await env.DB.batch([
					env.DB.prepare('UPDATE tasks SET due_date = ?, updated_at = ? WHERE id = ?').bind(due, now, task.id),
					logTask(env.DB, task.id, v.id, 'due_changed', `${task.due_date} → ${due}`)
				]);
				count++;
			}
		}
		if (request.headers.get('accept')?.includes('application/json')) return { ok: true, count };
		redirect(303, safeRedirect(back));
	}
};
