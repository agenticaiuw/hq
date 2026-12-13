import { error, redirect } from '@sveltejs/kit';
import { BOARD_STATUSES } from '$lib/tasks';
import { formatDue, isDate, isTime, todayIn } from '$lib/dates';
import { canCompleteTask, canManageTask, canSeeTask, isExec } from '$lib/perm';
import { safeRedirect } from '$lib/server/auth';
import { backlinksFor } from '$lib/server/knowledge';
import { all, logTask, nowIso, setTaskStatus, TASK_SELECT, taskById } from '$lib/server/db';
import { id, list, readForm, str, withNotice } from '$lib/server/form';
import { taskGithubItems } from '$lib/server/integrations';
import { loadMeeting } from '$lib/server/meetings';
import { notifyAssigned, notifyDueChanged, notifyTaskEnded, remindTask } from '$lib/server/reminders';
import { createTasks, readReminders, readRepeat } from '$lib/server/tasks';
import { dailyKey } from '$lib/tasks';
import type { TaskRow, TaskStatus } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

type Activity = { id: number; kind: string; body: string; created_at: string; member_id: number | null; member_name: string | null };

async function loadTask(db: D1Database, param: string) {
	const taskId = id(param);
	const task = taskId ? await taskById(db, taskId) : null;
	if (!task) error(404, 'Not found');
	return task;
}

export const load: PageServerLoad = async ({ params, url, locals: { env, viewer: v } }) => {
	const task = await loadTask(env.DB, params.id);
	if (!canSeeTask(v, task)) error(404, 'Not found');
	const [activity, rawCopies, meeting, githubItems, backlinks] = await Promise.all([
		all<Activity>(env.DB, 'SELECT a.id, a.kind, a.body, a.created_at, a.member_id, m.name AS member_name FROM task_activity a LEFT JOIN members m ON m.id = a.member_id WHERE a.task_id = ? ORDER BY a.created_at, a.id', task.id),
		task.group_id ? all<TaskRow>(env.DB, `${TASK_SELECT} WHERE t.group_id = ? ORDER BY a.name COLLATE NOCASE`, task.group_id) : Promise.resolve([]),
		task.meeting_id ? loadMeeting(env, v, String(task.meeting_id)) : null,
		taskGithubItems(env.DB, { taskId: task.id, text: `${task.title}\n${task.details}` }),
		backlinksFor(env.DB, v, `/tasks/${task.id}`)
	]);
	const copies = rawCopies.filter((c) => canSeeTask(v, c));
	const own = url.searchParams.get('mine') === '1' && copies.find((t) => t.assignee_id === v.id);
	if (own) redirect(302, `/tasks/${own.id}`);
	return {
		title: task.title,
		active: 'tasks' as const,
		today: todayIn(env.TIMEZONE),
		timeZone: env.TIMEZONE,
		task,
		activity,
		copies,
		meeting: meeting && { id: meeting.id, title: meeting.title },
		githubItems,
		overview: copies.length > 1 && url.searchParams.get('all') === '1',
		backlinks
	};
};

export const actions: Actions = {
	save: async ({ params, request, locals: { env, viewer: v } }) => {
		const task = await loadTask(env.DB, params.id);
		if (!canManageTask(v, task)) error(404, 'Not found');
		const form = await readForm(request);
		const title = str(form.title, 200);
		const details = str(form.details, 10_000);
		const due = str(form.due_date);
		const dueTime = isTime(str(form.due_time)) ? str(form.due_time) : '';
		const teamId = id(form.team);
		const urgent = str(form.urgent) === '1' ? 1 : 0;
		const reminders = readReminders(form);
		const { repeatDays, repeatUntil } = task.repeated ? { repeatDays: task.repeat_days, repeatUntil: task.repeat_until } : readRepeat(form, due);
		const wanted = [...new Set(list(form.assignee).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
		const edit = `/tasks/${task.id}/edit`;
		if (!title || !wanted.length) redirect(303, `${edit}?error=missing`);
		if (!isDate(due)) redirect(303, `${edit}?error=date`);
		if (!isExec(v) && teamId !== task.team_id && !(teamId && v.leadOf.has(teamId))) redirect(303, `${edit}?error=forbidden`);

		const db = env.DB;
		const copies = task.group_id ? await all<TaskRow>(db, `${TASK_SELECT} WHERE t.group_id = ? ORDER BY t.id`, task.group_id) : [{ ...task }];
		const staying = copies.filter((o) => wanted.includes(o.assignee_id));
		const leaving = copies.filter((o) => !wanted.includes(o.assignee_id));
		const adding = wanted.filter((a) => !copies.some((o) => o.assignee_id === a));

		let newIds: number[] = [];
		if (adding.length) {
			const made = await createTasks(env, v, { title, details, survey: !!task.club_needs_form, response: task.club_needs_response, assignees: adding, due, dueTime, teamId, meetingId: task.meeting_id, urgent: !!urgent, reminders, repeatDays, repeatUntil });
			if ('error' in made) redirect(303, `${edit}?error=${made.error}`);
			newIds = made.ids;
		}
		const groupId = task.group_id ?? staying[0]?.id ?? newIds[0];
		const stmts: D1PreparedStatement[] = [];
		if (copies.length + newIds.length - leaving.length > 1) {
			stmts.push(db.prepare('UPDATE tasks SET group_id = ? WHERE id IN (SELECT value FROM json_each(?))').bind(groupId, JSON.stringify([...staying.map((o) => o.id), ...newIds])));
		}
		const moved: number[] = [];
		const oldDue = new Map<number, { date: string; time: string }>();
		for (const o of staying) {
			const dueChanged = due !== o.due_date || dueTime !== o.due_time;
			if (dueChanged) {
				moved.push(o.id);
				oldDue.set(o.id, { date: o.due_date, time: o.due_time });
			}
			stmts.push(
				db.prepare(`UPDATE tasks SET title = ?, details = ?, team_id = ?, due_date = ?, due_time = ?, urgent = ?, reminders = ?, repeat_days = ?, repeat_until = ?, updated_at = ?, urgent_until = CASE WHEN ? THEN NULL ELSE urgent_until END, escalated_on = CASE WHEN ? THEN NULL ELSE escalated_on END, last_reminder_on = CASE WHEN ? THEN NULL ELSE last_reminder_on END WHERE id = ?`)
					.bind(title, details, teamId, due, dueTime, urgent, reminders, repeatDays, repeatUntil, nowIso(), urgent && !o.urgent ? 1 : 0, dueChanged ? 1 : 0, dueChanged ? 1 : 0, o.id)
			);
			if (dueChanged) stmts.push(logTask(db, o.id, v.id, 'due_changed', `${formatDue(o.due_date, o.due_time)} → ${formatDue(due, dueTime)}`));
			if (title !== o.title || details !== o.details || teamId !== o.team_id || urgent !== o.urgent || reminders !== (o.reminders ?? '') || repeatDays !== o.repeat_days || repeatUntil !== o.repeat_until) stmts.push(logTask(db, o.id, v.id, 'edited'));
			for (const gone of leaving) stmts.push(logTask(db, o.id, v.id, 'unassigned', `${gone.assignee_name} is no longer on this task.`));
		}
		for (const gone of leaving) stmts.push(db.prepare('DELETE FROM tasks WHERE id = ?').bind(gone.id));
		await db.batch(stmts);
		await notifyAssigned(env, v, newIds);
		await notifyDueChanged(env, v, moved, oldDue);
		await notifyTaskEnded(env, v, leaving, 'removed');
		const landing = staying.some((o) => o.id === task.id) ? task.id : (staying[0]?.id ?? newIds[0]);
		const shared = staying.length + newIds.length > 1;
		redirect(303, `/tasks/${landing}?${shared && landing !== task.id ? 'all=1&' : ''}ok=saved`);
	},
	status: async ({ params, request, locals: { env, viewer: v } }) => {
		const task = await loadTask(env.DB, params.id);
		const form = await readForm(request);
		const status = str(form.status) as TaskStatus;
		const allowed = ['dropped', 'done', 'open'].includes(status) && (canCompleteTask(v, task) || (status === 'dropped' && canManageTask(v, task)));
		const back = safeRedirect(str(form.back) || `/tasks/${task.id}`);
		if (!allowed) redirect(303, withNotice(back, 'error', 'forbidden'));
		if (status === 'dropped' && str(form.all) === '1' && task.group_id && canManageTask(v, task)) {
			const open = await all<TaskRow>(env.DB, `${TASK_SELECT} WHERE t.group_id = ? AND t.status = 'open'`, task.group_id);
			for (const t of open) await setTaskStatus(env.DB, t.id, 'dropped', v.id);
			await notifyTaskEnded(env, v, open, 'dropped');
		} else if (task.status !== status) {
			await setTaskStatus(env.DB, task.id, status, v.id);
			if (status === 'dropped') await notifyTaskEnded(env, v, [task], 'dropped');
		}
		if (status === 'done') {
			for (const otherId of list(form.also).map(id)) {
				const other = otherId ? await taskById(env.DB, otherId) : null;
				if (other && other.status === 'open' && other.repeat_days === 1 && dailyKey(other) === dailyKey(task) && canCompleteTask(v, other)) await setTaskStatus(env.DB, other.id, 'done', v.id);
			}
		}
		redirect(303, withNotice(back, 'ok', { done: 'done', open: 'reopened', dropped: 'dropped' }[status]));
	},
	boardMove: async ({ params, request, locals: { env, viewer: v } }) => {
		const task = await loadTask(env.DB, params.id);
		if (!canCompleteTask(v, task)) error(404, 'Not found');
		const form = await readForm(request);
		const next = BOARD_STATUSES.find(([status]) => status === str(form.status));
		const back = safeRedirect(str(form.back) || `/tasks/${task.id}`);
		if (!next) redirect(303, withNotice(back, 'error', 'missing'));
		const status = next[0];
		if (status !== task.status || !!task.board_in_progress) await setTaskStatus(env.DB, task.id, status, v.id, '', false);
		redirect(303, withNotice(back, 'ok', 'saved'));
	},
	comment: async ({ params, request, locals: { env, viewer: v } }) => {
		const task = await loadTask(env.DB, params.id);
		if (!canSeeTask(v, task)) error(404, 'Not found');
		const body = str((await readForm(request)).body, 5000);
		if (body) await logTask(env.DB, task.id, v.id, 'comment', body).run();
		redirect(303, `/tasks/${task.id}?ok=commented`);
	},
	remind: async ({ params, request, locals: { env, viewer: v } }) => {
		const task = await loadTask(env.DB, params.id);
		if (!canManageTask(v, task)) error(404, 'Not found');
		const form = await readForm(request);
		const back = `/tasks/${task.id}${str(form.all) === '1' ? '?all=1' : ''}`;
		const message = str(form.message, 2000);
		if (!message) redirect(303, withNotice(back, 'error', 'missing'));
		const { sent } = await remindTask(env, { id: v.id, name: v.name }, task, message);
		redirect(303, withNotice(back, sent ? 'ok' : 'error', sent ? 'reminded' : 'unreminded'));
	},
	remove: async ({ params, request, locals: { env, viewer: v } }) => {
		const task = await loadTask(env.DB, params.id);
		if (!canManageTask(v, task)) redirect(303, `/tasks/${task.id}?error=forbidden`);
		const db = env.DB;
		const others = task.group_id ? await all<{ id: number }>(db, 'SELECT id FROM tasks WHERE group_id = ? AND id != ? ORDER BY id', task.group_id, task.id) : [];
		if (!others.length) redirect(303, `/tasks/${task.id}?error=last`);
		await db.batch([db.prepare('DELETE FROM tasks WHERE id = ?').bind(task.id), ...others.map((o) => logTask(db, o.id, v.id, 'unassigned', `${task.assignee_name} is no longer on this task.`))]);
		await notifyTaskEnded(env, v, [task], 'removed');
		const back = safeRedirect(str((await readForm(request)).back) || '/');
		const gone = new RegExp(`^/tasks/${task.id}(?![0-9])`).test(back) || back === '/';
		redirect(303, withNotice(gone ? `/tasks/${others[0].id}?all=1` : back, 'ok', 'removed'));
	}
};
