import { formatDue, isDate, isTime } from '../dates.ts';
import { isExec } from '../perm.ts';
import { DEFAULT_TASK_REMINDERS_STR, serializeReminders, type BoardTask } from '../tasks.ts';
import type { Env, Viewer } from '../types.ts';
import { all, first, logTask, memberById, run } from './db.ts';
import { id, list, str, type FormData } from './form.ts';

export { BOARD_STATUSES, boardTaskHref, type BoardStatus, type BoardTask } from '../tasks.ts';

export const seen = (v: Viewer, task: BoardTask | null): task is BoardTask => !!task && (task.team_kind !== 'exec' || isExec(v));
export const canAssignOnBoard = (v: Viewer, team: number) => isExec(v) || v.leadOf.has(team);
export const canMoveBoardTask = (v: Viewer, task: Pick<BoardTask, 'team_id' | 'is_mine' | 'is_assigned'>) =>
	isExec(v) || !!task.is_mine || (!task.is_assigned && v.teamIds.has(task.team_id));
export const fields = (form: FormData) => ({ title: str(form.title, 200), details: str(form.details, 10000), due: str(form.due) || str(form.due_date) });

export function assignmentIds(form: FormData, key: string, eligible: number[]) {
	const valid = new Set(eligible);
	const ids = [...new Set(list(form[key]).map(id))];
	return ids.every((value): value is number => value !== null && valid.has(value)) ? ids : null;
}

export function insertAssignments(db: D1Database, task: string, team: number, people: number[], subteams: number[], changeToken: string) {
	return [
		db.prepare(`INSERT INTO board_task_people (task_id, team_id, member_id) SELECT ?1, ?2, value FROM json_each(?3) WHERE EXISTS (SELECT 1 FROM board_tasks WHERE id = ?1 AND change_token = ?4)`).bind(task, team, JSON.stringify(people), changeToken),
		db.prepare(`INSERT INTO board_task_subteams (task_id, team_id, subteam_id) SELECT ?1, ?2, value FROM json_each(?3) WHERE EXISTS (SELECT 1 FROM board_tasks WHERE id = ?1 AND change_token = ?4)`).bind(task, team, JSON.stringify(subteams), changeToken)
	];
}

const BOARD_SELECT = `SELECT b.*, t.name AS team_name, t.kind AS team_kind,
	 (SELECT group_concat(m.name, ', ') FROM board_task_people x JOIN members m ON m.id = x.member_id WHERE x.task_id = b.id AND m.active = 1) AS people,
	 (SELECT group_concat(s.name, ', ') FROM board_task_subteams x JOIN subteams s ON s.id = x.subteam_id WHERE x.task_id = b.id AND s.archived = 0) AS subteams,
	 (SELECT group_concat(name, ', ') FROM (SELECT DISTINCT m.id, m.name FROM board_task_recipients r JOIN members m ON m.id = r.member_id WHERE r.task_id = b.id AND m.active = 1 ORDER BY m.name COLLATE NOCASE)) AS responsible_people,
	 EXISTS (SELECT 1 FROM board_task_people x JOIN members m ON m.id = x.member_id WHERE x.task_id = b.id AND m.active = 1)
	  OR EXISTS (SELECT 1 FROM board_task_subteams x JOIN subteams s ON s.id = x.subteam_id WHERE x.task_id = b.id AND s.archived = 0) AS is_assigned,
	 EXISTS (SELECT 1 FROM board_task_recipients r WHERE r.task_id = b.id AND r.member_id = ?1) AS is_mine
	 FROM board_tasks b JOIN teams t ON t.id = b.team_id`;

export const boardTask = (db: D1Database, viewer: number, taskId: string) => first<BoardTask>(db, `${BOARD_SELECT} WHERE b.id = ?2`, viewer, taskId);

export function boardTasks(
	db: D1Database,
	viewer: number,
	options: { team?: number | null; teamIds?: number[]; subteam?: number | null; subteams?: number[]; assignee?: number | null; createdBy?: number | null; excludeAssignee?: number | null; assignedOnly?: boolean; excludeExec?: boolean; status?: string; openOrDoneSince?: string; q?: string; today?: string } = {}
) {
	const params: (string | number)[] = [viewer];
	const bind = (v: string | number) => `?${params.push(v)}`;
	const where: string[] = [];
	if (options.excludeExec) where.push("t.kind != 'exec'");
	if (options.team) where.push(`b.team_id = ${bind(options.team)}`);
	if (options.teamIds) where.push(`b.team_id IN (SELECT value FROM json_each(${bind(JSON.stringify(options.teamIds))}))`);
	if (options.subteam) where.push(`EXISTS (SELECT 1 FROM board_task_subteams x WHERE x.task_id = b.id AND x.subteam_id = ${bind(options.subteam)})`);
	if (options.subteams?.length) where.push(`EXISTS (SELECT 1 FROM board_task_subteams x WHERE x.task_id = b.id AND x.subteam_id IN (SELECT value FROM json_each(${bind(JSON.stringify(options.subteams))})))`);
	if (options.assignee) where.push(`EXISTS (SELECT 1 FROM board_task_recipients r WHERE r.task_id = b.id AND r.member_id = ${bind(options.assignee)})`);
	if (options.createdBy) where.push(`b.created_by = ${bind(options.createdBy)}`);
	if (options.excludeAssignee) where.push(`NOT EXISTS (SELECT 1 FROM board_task_recipients r WHERE r.task_id = b.id AND r.member_id = ${bind(options.excludeAssignee)})`);
	if (options.assignedOnly) where.push(`(EXISTS (SELECT 1 FROM board_task_people x JOIN members m ON m.id = x.member_id WHERE x.task_id = b.id AND m.active = 1) OR EXISTS (SELECT 1 FROM board_task_subteams x JOIN subteams s ON s.id = x.subteam_id WHERE x.task_id = b.id AND s.archived = 0))`);
	if (options.status === 'open' || options.status === 'overdue') where.push("b.status IN ('open', 'in_progress')");
	if (options.status === 'overdue' && options.today) where.push(`b.due_date < ${bind(options.today)}`);
	if (options.status === 'done' || options.status === 'dropped') where.push(`b.status = ${bind(options.status)}`);
	if (options.openOrDoneSince) where.push(`(b.status IN ('open', 'in_progress') OR (b.status = 'done' AND EXISTS (SELECT 1 FROM board_task_activity a WHERE a.task_id = b.id AND a.kind = 'moved' AND a.created_at >= ${bind(options.openOrDoneSince)})))`);
	if (options.q) { const q = bind(`%${options.q}%`); where.push(`(b.title LIKE ${q} OR b.details LIKE ${q})`); }
	return all<BoardTask>(db, `${BOARD_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY b.due_date, b.created_at, b.id LIMIT 300`, ...params);
}

export const boardLog = (db: D1Database, task: string, actor: number, kind: 'created' | 'claimed' | 'moved' | 'edited' | 'comment', body = '', onlyAfterChange = false) =>
	db.prepare(`INSERT INTO board_task_activity (task_id, member_id, kind, body) SELECT ?, ?, ?, ? ${onlyAfterChange ? 'WHERE changes() > 0' : ''}`).bind(task, actor, kind, body);

export async function createTasks(
	env: Env,
	v: Viewer,
	input: { survey?: boolean; response?: number | null; title: string; details: string; assignees: number[]; due: string; dueTime?: string; teamId: number | null; teamOf?: (assignee: number) => number | null; meetingId: number | null; urgent?: boolean; reminders?: string; repeatDays?: number; repeatUntil?: string | null; allLeads?: boolean }
): Promise<{ ids: number[] } | { error: string }> {
	if (!input.title || !input.assignees.length) return { error: 'missing' };
	if (!isDate(input.due)) return { error: 'date' };
	const teamOf = input.teamOf ?? (() => input.teamId);
	const assignees = [...new Set(input.assignees)];
	const reminders = input.reminders ?? DEFAULT_TASK_REMINDERS_STR;
	if (!isExec(v)) {
		for (const a of assignees) {
			const team = teamOf(a);
			if (a !== v.id ? !(team && v.leadOf.has(team)) : team !== null && !v.teamIds.has(team)) return { error: 'forbidden' };
		}
	}
	const ids: number[] = [];
	for (const assignee of assignees) {
		const person = await memberById(env.DB, assignee);
		if (!person?.active) continue;
		const res = input.allLeads
			? await run(
					env.DB,
					'INSERT INTO tasks (title, details, assignee_id, assigned_by, team_id, meeting_id, due_date, due_time, urgent, reminders, repeat_days, repeat_until, club_needs_form, club_needs_response, all_leads) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
					input.title, input.details, assignee, v.id, teamOf(assignee), input.meetingId, input.due, isTime(input.dueTime) ? input.dueTime : '',
					input.urgent ? 1 : 0, reminders, input.repeatDays ?? 0, input.repeatUntil ?? null, input.survey ? 1 : 0, input.response ?? null
				)
			: await run(
					env.DB,
					'INSERT INTO tasks (title, details, assignee_id, assigned_by, team_id, meeting_id, due_date, due_time, urgent, reminders, repeat_days, repeat_until, club_needs_form, club_needs_response) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
					input.title, input.details, assignee, v.id, teamOf(assignee), input.meetingId, input.due, isTime(input.dueTime) ? input.dueTime : '',
					input.urgent ? 1 : 0, reminders, input.repeatDays ?? 0, input.repeatUntil ?? null, input.survey ? 1 : 0, input.response ?? null
				);
		const taskId = Number(res.meta.last_row_id);
		ids.push(taskId);
		await logTask(env.DB, taskId, v.id, 'created', assignee === v.id ? '' : `Assigned to ${person.name}, due ${formatDue(input.due, input.dueTime)}`).run();
	}
	if (ids.length > 1) await run(env.DB, 'UPDATE tasks SET group_id = ? WHERE id IN (SELECT value FROM json_each(?))', ids[0], JSON.stringify(ids));
	return ids.length ? { ids } : { error: 'missing' };
}

export function readRepeat(form: Record<string, unknown>, due: string) {
	const days = Number(str(form.repeat));
	const repeatDays = days === 1 || days === 7 || days === 14 ? days : 0;
	const until = str(form.repeat_until);
	return { repeatDays, repeatUntil: repeatDays && isDate(until) && until >= due ? until : null };
}

export const readReminders = (form: Record<string, unknown>) =>
	str(form.reminders_set) === '1' ? serializeReminders(list(form.remind)) : DEFAULT_TASK_REMINDERS_STR;
