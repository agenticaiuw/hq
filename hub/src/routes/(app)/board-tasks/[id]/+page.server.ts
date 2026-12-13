import { error, redirect } from '@sveltejs/kit';
import { BOARD_STATUSES, boardTaskHref } from '$lib/tasks';
import { isDate, todayIn } from '$lib/dates';
import { isExec } from '$lib/perm';
import { safeRedirect } from '$lib/server/auth';
import { backlinksFor } from '$lib/server/knowledge';
import { assignmentIds, boardLog, boardTask, canAssignOnBoard, canMoveBoardTask, fields, insertAssignments, seen } from '$lib/server/tasks';
import { all, roster } from '$lib/server/db';
import { id, readForm, str, withNotice } from '$lib/server/form';
import { taskGithubItems } from '$lib/server/integrations';
import { notifyBoardAssigned } from '$lib/server/reminders';
import { teamRoster, teamSubteams } from '$lib/server/teams';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals: { env, viewer: v } }) => {
	const db = env.DB;
	const task = await boardTask(db, v.id, params.id);
	if (!seen(v, task)) error(404, 'Not found');
	const manager = canAssignOnBoard(v, task.team_id);
	const [activity, members, subteams, people, groups, githubItems, backlinks] = await Promise.all([
		all<{ member_id: number; name: string; kind: string; body: string; created_at: string }>(db, 'SELECT a.member_id, m.name, a.kind, a.body, a.created_at FROM board_task_activity a JOIN members m ON m.id = a.member_id WHERE a.task_id = ? ORDER BY a.id', task.id),
		manager ? teamRoster(db, task.team_id) : undefined,
		manager ? teamSubteams(db, task.team_id) : undefined,
		all<{ id: number; name: string }>(db, 'SELECT m.id, m.name FROM board_task_people p JOIN members m ON m.id = p.member_id WHERE p.task_id = ? ORDER BY m.name COLLATE NOCASE', task.id),
		all<{ id: number; name: string }>(db, 'SELECT s.id, s.name FROM board_task_subteams g JOIN subteams s ON s.id = g.subteam_id WHERE g.task_id = ? ORDER BY s.name COLLATE NOCASE', task.id),
		taskGithubItems(db, { taskId: task.id, board: true, text: `${task.title}\n${task.details}` }),
		backlinksFor(db, v, `/board-tasks/${task.id}`)
	]);
	return {
		title: task.title,
		active: 'tasks' as const,
		today: todayIn(env.TIMEZONE),
		timeZone: env.TIMEZONE,
		task,
		manager,
		activity,
		members: members && roster(members),
		subteams: subteams?.filter((s) => !s.archived).map(({ id, name }) => ({ id, name })),
		assignedPeople: new Set(people.map((p) => p.id)),
		assignedSubteams: new Set(groups.map((g) => g.id)),
		assignedPeopleList: people,
		assignedSubteamsList: groups,
		githubItems,
		backlinks
	};
};

export const actions: Actions = {
	claim: async ({ params, request, locals: { env, viewer: v } }) => {
		const db = env.DB;
		const task = await boardTask(db, v.id, params.id);
		if (!seen(v, task) || !v.teamIds.has(task.team_id)) error(404, 'Not found');
		const back = safeRedirect(str((await readForm(request)).back) || boardTaskHref(task.id));
		const [result] = await db.batch([
			db.prepare(`INSERT INTO board_task_people (task_id, team_id, member_id)
				SELECT b.id, b.team_id, ?2 FROM board_tasks b WHERE b.id = ?1 AND b.status IN ('open', 'in_progress')
				AND EXISTS (SELECT 1 FROM team_members WHERE team_id = b.team_id AND member_id = ?2)
				AND NOT EXISTS (SELECT 1 FROM board_task_people x JOIN members m ON m.id = x.member_id WHERE x.task_id = b.id AND m.active = 1)
				AND NOT EXISTS (SELECT 1 FROM board_task_subteams x JOIN subteams s ON s.id = x.subteam_id WHERE x.task_id = b.id AND s.archived = 0)
				ON CONFLICT(task_id, member_id) DO NOTHING`).bind(task.id, v.id),
			boardLog(db, task.id, v.id, 'claimed', '', true),
			db.prepare('UPDATE board_tasks SET version = version + 1 WHERE id = ? AND changes() > 0').bind(task.id)
		]);
		redirect(303, withNotice(back, result.meta.changes ? 'ok' : 'error', result.meta.changes ? 'assigned-self' : 'stale'));
	},
	comment: async ({ params, request, locals: { env, viewer: v } }) => {
		const task = await boardTask(env.DB, v.id, params.id);
		if (!seen(v, task)) error(404, 'Not found');
		const text = str((await readForm(request)).body);
		if (text) await boardLog(env.DB, task.id, v.id, 'comment', text).run();
		redirect(303, `${boardTaskHref(task.id)}?${text ? 'ok=commented' : 'error=missing'}`);
	},
	edit: async ({ params, request, locals: { env, viewer: v } }) => {
		const db = env.DB;
		const task = await boardTask(db, v.id, params.id);
		if (!seen(v, task)) error(404, 'Not found');
		const manager = canAssignOnBoard(v, task.team_id);
		if (!manager && task.created_by !== v.id) error(404, 'Not found');
		const form = await readForm(request);
		const { title, details, due } = fields(form);
		const href = boardTaskHref(task.id);
		if (!title || !isDate(due)) redirect(303, `${href}?error=${title ? 'date' : 'missing'}`);
		const change = crypto.randomUUID();
		const writes = [db.prepare('UPDATE board_tasks SET title = ?, details = ?, due_date = ?, version = version + 1, change_token = ? WHERE id = ? AND version = ?').bind(title, details, due, change, task.id, id(form.version))];
		if (manager) {
			const [members, subteams] = await Promise.all([teamRoster(db, task.team_id), teamSubteams(db, task.team_id)]);
			const people = assignmentIds(form, 'person', members.map((m) => m.id));
			const groups = assignmentIds(form, 'subteam', subteams.filter((s) => !s.archived).map((s) => s.id));
			if (!people || !groups) redirect(303, `${href}?error=selection`);
			writes.push(
				db.prepare('DELETE FROM board_task_people WHERE task_id = ?1 AND member_id IN (SELECT id FROM members WHERE active = 1) AND EXISTS (SELECT 1 FROM board_tasks WHERE id = ?1 AND change_token = ?2)').bind(task.id, change),
				db.prepare('DELETE FROM board_task_subteams WHERE task_id = ?1 AND subteam_id IN (SELECT id FROM subteams WHERE archived = 0) AND EXISTS (SELECT 1 FROM board_tasks WHERE id = ?1 AND change_token = ?2)').bind(task.id, change),
				...insertAssignments(db, task.id, task.team_id, people, groups, change)
			);
		}
		writes.push(db.prepare(`INSERT INTO board_task_activity (task_id, member_id, kind, body) SELECT id, ?, 'edited', '' FROM board_tasks WHERE id = ? AND change_token = ?`).bind(v.id, task.id, change));
		const before = new Set((await all<{ member_id: number }>(db, 'SELECT member_id FROM board_task_recipients WHERE task_id = ?', task.id)).map((r) => r.member_id));
		const [result] = await db.batch(writes);
		if (result.meta.changes && manager) await notifyBoardAssigned(env, v, { ...task, title, due_date: due }, before);
		redirect(303, `${href}?${result.meta.changes ? 'ok=saved' : 'error=stale'}`);
	},
	move: async ({ params, request, locals: { env, viewer: v } }) => {
		const db = env.DB;
		const task = await boardTask(db, v.id, params.id);
		if (!seen(v, task) || !canMoveBoardTask(v, task)) error(404, 'Not found');
		const form = await readForm(request);
		const next = BOARD_STATUSES.find(([key]) => key === str(form.status));
		const back = safeRedirect(str(form.back) || boardTaskHref(task.id));
		if (!next) redirect(303, withNotice(back, 'error', 'missing'));
		if (next[0] === task.status && id(form.version) === task.version) redirect(303, back);
		const onTeam = v.teamIds.has(task.team_id) ? 1 : 0;
		const [result] = await db.batch([
			db.prepare(`UPDATE board_tasks SET status = ?1, version = version + 1 WHERE id = ?2 AND version = ?3
				AND (?4 = 1 OR EXISTS (SELECT 1 FROM board_task_recipients WHERE task_id = ?2 AND member_id = ?5)
				OR (?6 = 1 AND NOT EXISTS (SELECT 1 FROM board_task_people x JOIN members m ON m.id = x.member_id WHERE x.task_id = ?2 AND m.active = 1)
				AND NOT EXISTS (SELECT 1 FROM board_task_subteams x JOIN subteams s ON s.id = x.subteam_id WHERE x.task_id = ?2 AND s.archived = 0)))`)
				.bind(next[0], task.id, id(form.version), isExec(v) ? 1 : 0, v.id, onTeam),
			boardLog(db, task.id, v.id, 'moved', next[1], true)
		]);
		redirect(303, withNotice(back, result.meta.changes ? 'ok' : 'error', result.meta.changes ? 'saved' : 'stale'));
	}
};
