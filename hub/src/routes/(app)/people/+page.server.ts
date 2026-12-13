import { redirect } from '@sveltejs/kit';
import { todayIn } from '$lib/dates';
import { canRunBusiness, isExec } from '$lib/perm';
import { all, TASK_COUNT, teams } from '$lib/server/db';
import { canManageRoles, id, isEmail, readForm, str } from '$lib/server/form';
import { valuesFromSections } from '$lib/server/knowledge';
import { saveStandalonePublicField, standalonePublicField } from '$lib/server/knowledge-public';
import { notifyTeamAdded } from '$lib/server/reminders';
import { addPerson, addToTeam, boardPerson, type BoardRow } from '$lib/server/teams';
import { siteFeed } from '$lib/server/website';
import type { BoardPerson } from '$lib/ui';
import type { Actions, PageServerLoad } from './$types';

const leaderTier = (r: Pick<BoardPerson, 'is_owner' | 'role' | 'is_lead'>) => (r.is_owner ? 0 : r.role === 'exec' ? 1 : r.is_lead ? 2 : 3);
const execOrder = (r: Pick<BoardPerson, 'role' | 'title'>) => (r.role === 'exec' && /vice president/i.test(r.title) ? 0 : 1);

async function loadBoardRows(db: D1Database, today: string, exec: boolean, showInactive: boolean): Promise<BoardRow[]> {
	const memberWhere = showInactive ? '' : 'WHERE m.active = 1';
	const stmts: D1PreparedStatement[] = [
		db.prepare(`SELECT m.id, m.name, m.email, m.role, m.title, m.major, m.discord, m.active, m.is_owner FROM members m ${memberWhere} ORDER BY m.name COLLATE NOCASE`),
		db.prepare(`SELECT x.member_id, tm.id AS team_id, tm.name AS team_name, tm.kind AS team_kind, x.is_lead, COALESCE(x.title, '') AS team_title FROM team_members x JOIN teams tm ON tm.id = x.team_id WHERE tm.archived = 0`)
	];
	if (exec) {
		stmts.push(
			db.prepare(
				`SELECT t.assignee_id AS member_id,
					${TASK_COUNT} FILTER (WHERE t.status = 'open') AS open,
					${TASK_COUNT} FILTER (WHERE t.status = 'open' AND t.due_date < ?1) AS overdue,
					SUM(CASE WHEN t.status = 'done' THEN 1 ELSE 0 END) AS done,
					SUM(CASE WHEN t.status = 'done' AND substr(t.completed_at, 1, 10) <= t.due_date THEN 1 ELSE 0 END) AS on_time
				 FROM tasks t WHERE t.status IN ('open', 'done') GROUP BY t.assignee_id`
			).bind(today),
			db.prepare(
				`SELECT a.member_id,
					COUNT(*) AS marked,
					SUM(CASE WHEN a.status IN ('present', 'late') THEN 1 ELSE 0 END) AS attended,
					SUM(CASE WHEN a.status = 'excused' THEN 1 ELSE 0 END) AS excused
				 FROM attendance a JOIN meetings mt ON mt.id = a.meeting_id
				 WHERE mt.kind = 'meeting' GROUP BY a.member_id`
			)
		);
	}
	const res = await db.batch(stmts);
	const members = (res[0]?.results ?? []) as Array<Pick<BoardRow, 'id' | 'name' | 'email' | 'role' | 'title' | 'major' | 'discord' | 'active' | 'is_owner'>>;
	const roleRows = (res[1]?.results ?? []) as Array<{ member_id: number; team_id: number; team_name: string; team_kind: 'exec' | 'project'; is_lead: number; team_title: string }>;
	const taskMap = new Map<number, { open: number; overdue: number; done: number; on_time: number }>();
	const attMap = new Map<number, { marked: number; attended: number; excused: number }>();
	if (exec) {
		for (const r of (res[2]?.results ?? []) as Array<{ member_id: number; open: number; overdue: number; done: number; on_time: number }>) taskMap.set(r.member_id, r);
		for (const r of (res[3]?.results ?? []) as Array<{ member_id: number; marked: number; attended: number; excused: number }>) attMap.set(r.member_id, r);
	}
	const rolesByMember = new Map<number, typeof roleRows>();
	for (const r of roleRows) (rolesByMember.get(r.member_id) ?? rolesByMember.set(r.member_id, []).get(r.member_id)!).push(r);
	return members.map((m) => {
		const rs = rolesByMember.get(m.id) ?? [];
		const tk = taskMap.get(m.id);
		const at = attMap.get(m.id);
		return {
			...m,
			open: Number(tk?.open ?? 0),
			overdue: Number(tk?.overdue ?? 0),
			done: Number(tk?.done ?? 0),
			on_time: Number(tk?.on_time ?? 0),
			marked: Number(at?.marked ?? 0),
			attended: Number(at?.attended ?? 0),
			excused: Number(at?.excused ?? 0),
			team_names: rs.map((r) => r.team_name).join(', ') || null,
			is_lead: rs.some((r) => r.is_lead) ? 1 : 0,
			team_roles_json: JSON.stringify(rs.map(({ team_id, team_name, team_kind, is_lead, team_title }) => ({ team_id, team_name, team_kind, is_lead, team_title })))
		};
	});
}

export const load: PageServerLoad = async ({ url, locals: { env, viewer: v } }) => {
	const today = todayIn(env.TIMEZONE);
	const exec = isExec(v);
	const showInactive = exec && url.searchParams.get('inactive') === '1';
	const business = canRunBusiness(v);
	const [rows, teamList, feed] = await Promise.all([
		loadBoardRows(env.DB, today, exec, showInactive),
		teams(env.DB),
		business ? siteFeed(env.DB) : Promise.resolve(null)
	]);
	const boardField = feed ? await standalonePublicField(env.DB, 'board', true, feed) : null;
	const live = feed ? valuesFromSections(feed.sections) : {};
	const people = rows.map(boardPerson).sort(
		(a, b) =>
			leaderTier(a) - leaderTier(b) ||
			(leaderTier(a) === 1 ? execOrder(a) - execOrder(b) : 0) ||
			(exec && leaderTier(a) === 3 ? b.overdue - a.overdue || b.open - a.open : 0) ||
			a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
	);
	const visibleTeams = (exec ? teamList : teamList.filter((t) => t.kind !== 'exec')).map(({ id, name }) => ({ id, name }));
	const base = { title: 'People', active: 'people' as const, showInactive, boardField, live, teams: visibleTeams };
	if (!exec) {
		return {
			...base,
			exec: false as const,
			roster: people.map((r) => ({
				id: r.id,
				name: r.name,
				title: r.title,
				role: r.role,
				is_owner: r.is_owner,
				is_lead: r.is_lead,
				major: r.major,
				team_names: r.team_names,
				team_roles: (r.team_roles ?? []).filter((t) => t.team_kind !== 'exec')
			}))
		};
	}
	return { ...base, exec: true as const, rows: people };
};

export const actions: Actions = {
	publicFields: ({ request, locals: { env, viewer } }) => saveStandalonePublicField(request, env, viewer, 'board', '/people'),
	add: async ({ request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const form = await readForm(request);
		const memberId = await addPerson(env.DB, str(form.name), str(form.email), true);
		if (!memberId) redirect(303, str(form.name) && str(form.email) ? '/people?error=email' : '/people?error=missing');
		const teamId = id(form.team);
		if (teamId && (await addToTeam(env.DB, teamId, memberId))) await notifyTeamAdded(env, v, teamId, memberId);
		redirect(303, '/people?ok=imported');
	},
	import: async ({ request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const rolesOk = await canManageRoles(env.DB, v);
		const lines = str((await readForm(request)).lines, 50_000).split(/\r?\n/);
		const stmts: D1PreparedStatement[] = [];
		for (const line of lines) {
			const [name, email, role] = line.split(/[,\t]/).map((s) => s.trim());
			if (!name || !email || !isEmail(email)) continue;
			const isExecRow = rolesOk && /^exec/i.test(role ?? '');
			stmts.push(
				env.DB.prepare(
					`INSERT INTO members (name, email, role) VALUES (?, ?, ?)
					 ON CONFLICT(email) DO UPDATE SET name = excluded.name, active = 1${isExecRow ? ", role = 'exec'" : ''}
					 WHERE members.is_owner = 0`
				).bind(name.slice(0, 100), email.toLowerCase().slice(0, 200), isExecRow ? 'exec' : 'member')
			);
		}
		if (stmts.length) await env.DB.batch(stmts);
		redirect(303, stmts.length ? '/people?ok=imported' : '/people?error=missing');
	}
};
