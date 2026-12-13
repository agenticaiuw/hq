import type { Member, MeetingRow, MeetingTeam, TaskRow, TaskStatus, Team, Viewer } from '../types.ts';

export type Param = string | number | null;

const TRANSIENT_D1 = /D1_ERROR|overloaded|SQLITE_BUSY|database is locked|network|reset|timeout|unavailable|temporarily|exceeded|internal error/i;

async function withRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
	let lastErr: unknown;
	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			return await fn();
		} catch (err) {
			lastErr = err;
			const msg = err instanceof Error ? err.message : String(err);
			if (attempt === retries || !TRANSIENT_D1.test(msg)) throw err;
			await new Promise((r) => setTimeout(r, 120 * (attempt + 1)));
		}
	}
	throw lastErr;
}

export async function all<T>(db: D1Database, sql: string, ...params: Param[]): Promise<T[]> {
	return (await withRetry(() => db.prepare(sql).bind(...params).all<T>())).results;
}

export function first<T>(db: D1Database, sql: string, ...params: Param[]): Promise<T | null> {
	return withRetry(() => db.prepare(sql).bind(...params).first<T>());
}

export function run(db: D1Database, sql: string, ...params: Param[]) {
	return withRetry(() => db.prepare(sql).bind(...params).run());
}

export async function batchRun(db: D1Database, stmts: D1PreparedStatement[], chunk = 40) {
	for (let i = 0; i < stmts.length; i += chunk) await withRetry(() => db.batch(stmts.slice(i, i + chunk)));
}

export const nowIso = () => new Date().toISOString();

// ---------- members and teams ----------

export function memberByEmail(db: D1Database, email: string) {
	return first<Member>(db, 'SELECT * FROM members WHERE email = ?', email.trim().toLowerCase());
}

export function memberById(db: D1Database, id: number) {
	return first<Member>(db, 'SELECT * FROM members WHERE id = ?', id);
}

export function activeMembers(db: D1Database) {
	return all<Member>(db, 'SELECT * FROM members WHERE active = 1 ORDER BY name COLLATE NOCASE');
}

export function teams(db: D1Database, includeArchived = false) {
	return all<Team>(
		db,
		`SELECT t.* FROM teams t
		 LEFT JOIN kb_pages p ON p.team_id = t.id AND p.removed_at = ''
		 ${includeArchived ? '' : 'WHERE t.archived = 0'}
		 ORDER BY t.kind = 'project', COALESCE(p.sort, 999999), t.name COLLATE NOCASE`
	).catch(() =>
		all<Team>(db, `SELECT * FROM teams ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY kind = 'project', name COLLATE NOCASE`)
	);
}

/** Legacy fallback name for the team that runs the website, social posts and outside contacts (replaced by teams.is_business). */
export const BUSINESS_TEAM = 'Business';

export type ViewerTeamRow = { team_id: number; is_lead: number; can_manage_page?: number; name: string; is_business?: number };

export function viewerFromRows(member: Member, rows: ViewerTeamRow[]): Viewer {
	return {
		...member,
		teamIds: new Set(rows.map((r) => r.team_id)),
		leadOf: new Set(rows.filter((r) => r.is_lead).map((r) => r.team_id)),
		canManagePageTeamIds: new Set(rows.filter((r) => r.is_lead || r.can_manage_page).map((r) => r.team_id)),
		business: rows.some((r) => (r.is_business !== undefined ? !!r.is_business : r.name === BUSINESS_TEAM))
	};
}

export async function loadViewer(db: D1Database, member: Member): Promise<Viewer> {
	const rows = await all<ViewerTeamRow>(
		db,
		'SELECT x.team_id, (x.is_lead AND t.archived = 0) AS is_lead, (COALESCE(x.can_manage_page, 0) AND t.archived = 0) AS can_manage_page, t.name, t.is_business FROM team_members x JOIN teams t ON t.id = x.team_id WHERE x.member_id = ?',
		member.id
	).catch(() =>
		all<ViewerTeamRow>(
			db,
			'SELECT x.team_id, (x.is_lead AND t.archived = 0) AS is_lead, t.name FROM team_members x JOIN teams t ON t.id = x.team_id WHERE x.member_id = ?',
			member.id
		)
	);
	return viewerFromRows(member, rows);
}

// ---------- tasks ----------

export const TASK_SELECT = `
	SELECT t.*,
		a.name AS assignee_name, a.email AS assignee_email,
		b.name AS assigner_name,
		tm.name AS team_name, tm.kind AS team_kind,
		m.title AS meeting_title
	FROM tasks t
	JOIN members a ON a.id = t.assignee_id
	LEFT JOIN members b ON b.id = t.assigned_by
	LEFT JOIN teams tm ON tm.id = t.team_id
	LEFT JOIN meetings m ON m.id = t.meeting_id`;

/**
 * SQL that limits tasks to what a non-exec can see: their own, ones they assigned,
 * and tasks of project teams they're on. `?1` must be bound to the viewer's id.
 */
export const TASK_VISIBLE = `(
	t.assignee_id = ?1 OR t.assigned_by = ?1
	OR (tm.kind = 'project' AND t.team_id IN (SELECT team_id FROM team_members WHERE member_id = ?1))
)`;

/** Progress of every shared task among `tasks`, counting all copies, not just the ones listed. */
export async function groupStats(db: D1Database, tasks: Pick<TaskRow, 'group_id'>[]): Promise<Map<number, { total: number; done: number }>> {
	const ids = [...new Set(tasks.map((t) => t.group_id).filter((g) => g !== null))];
	if (!ids.length) return new Map();
	const rows = await all<{ id: number; total: number; done: number }>(
		db,
		`SELECT group_id AS id, SUM(status != 'dropped') AS total, SUM(status = 'done') AS done
		 FROM tasks WHERE group_id IN (SELECT value FROM json_each(?)) GROUP BY group_id`,
		JSON.stringify(ids)
	);
	return new Map(rows.map((r) => [r.id, r]));
}

export function taskById(db: D1Database, id: number) {
	return first<TaskRow>(db, `${TASK_SELECT} WHERE t.id = ?`, id);
}

/**
 * Counts tasks `t`, with one person's daily task counted once however many of its days are open:
 * the same rule as foldDaily, so counts match the lists.
 */
export const TASK_COUNT = `COUNT(DISTINCT CASE WHEN t.repeat_days = 1 THEN 'daily|' || t.assignee_id || '|' || COALESCE(t.team_id, '') || '|' || t.title ELSE t.id END)`;

export function logTask(db: D1Database, taskId: number, memberId: number | null, kind: string, body = '') {
	return db
		.prepare('INSERT INTO task_activity (task_id, member_id, kind, body) VALUES (?, ?, ?, ?)')
		.bind(taskId, memberId, kind, body);
}

export function setTaskStatus(db: D1Database, taskId: number, status: TaskStatus, actorId: number | null, note = '', inProgress = false) {
	const now = nowIso();
	return db.batch([
		db.prepare('UPDATE tasks SET status = ?, completed_at = ?, updated_at = ?, board_in_progress = ? WHERE id = ?').bind(status, status === 'done' ? now : null, now, inProgress ? 1 : 0, taskId),
		logTask(db, taskId, actorId, inProgress ? 'progress' : status === 'open' ? 'reopened' : status, note)
	]);
}

// ---------- meetings ----------

/** Every team meeting `m` is for, as JSON. Read it with meetingTeams(). */
export const MEETING_TEAMS_JSON = `(
	SELECT json_group_array(json_object('id', mt_t.id, 'name', mt_t.name, 'kind', mt_t.kind))
	FROM meeting_teams mt_x JOIN teams mt_t ON mt_t.id = mt_x.team_id WHERE mt_x.meeting_id = m.id
) AS teams_json`;

/** The host's name, or "Ann Lee and Ben Park" when there's a second host. */
export const HOST_NAMES = `CASE
		WHEN m.cohost_id IS NULL THEN (SELECT name FROM members WHERE id = m.host_id)
		WHEN m.host_id IS NULL THEN (SELECT name FROM members WHERE id = m.cohost_id)
		ELSE (SELECT name FROM members WHERE id = m.host_id) || ' and ' || (SELECT name FROM members WHERE id = m.cohost_id)
	END AS host_name`;

export const MEETING_SELECT = `
	SELECT m.*, tm.name AS team_name, tm.kind AS team_kind, ${HOST_NAMES}, ${MEETING_TEAMS_JSON}
	FROM meetings m JOIN teams tm ON tm.id = m.team_id`;

export { meetingTeams, teamNames } from '../meetings.ts';

/** Same idea as TASK_VISIBLE, for meetings; club events are open to everyone. `?1` is the viewer's id. */
export const MEETING_VISIBLE = `(CASE WHEN m.all_leads = 1 THEN m.created_by = ?1 OR ?1 IN (SELECT member_id FROM all_lead_attendees) ELSE
	m.kind = 'event'
	OR m.created_by = ?1
	OR m.id IN (
		SELECT mv.meeting_id FROM meeting_teams mv JOIN teams tv ON tv.id = mv.team_id
		JOIN team_members xv ON xv.team_id = mv.team_id WHERE xv.member_id = ?1 AND tv.kind = 'project'
	)
	OR m.id IN (SELECT meeting_id FROM attendance WHERE member_id = ?1)
	OR m.id IN (SELECT meeting_id FROM meeting_invites WHERE member_id = ?1)
END)`;

/**
 * Members (`mb`) a meeting is for: everyone on any of its teams, every exec if one of them is the
 * exec team, and anyone invited. `?1` is the meeting's id.
 */
export const MEETING_EXPECTED = `(CASE WHEN (SELECT lm.all_leads FROM meetings lm WHERE lm.id = ?1) = 1
	THEN mb.id IN (SELECT member_id FROM all_lead_attendees) ELSE
	(mb.id NOT IN (SELECT member_id FROM meeting_skips WHERE meeting_id = ?1) AND (
		mb.id IN (SELECT xe.member_id FROM team_members xe JOIN meeting_teams me ON me.team_id = xe.team_id WHERE me.meeting_id = ?1)
		OR (mb.role = 'exec' AND EXISTS (SELECT 1 FROM meeting_teams me JOIN teams te ON te.id = me.team_id WHERE me.meeting_id = ?1 AND te.kind = 'exec'))
	))
	OR mb.id IN (SELECT member_id FROM meeting_invites WHERE meeting_id = ?1)
END)`;

/**
 * Team ids for each active member, counting every exec as on the exec team the way meetings do.
 * Pickers use it to tick a whole team at once.
 */
/** SQL for "this task belongs to team ?N": explicitly filed under that team. */
export const TASK_ON_TEAM = (n: number) => `t.team_id = ?${n}`;

export async function teamsByMember(db: D1Database) {
	const rows = await all<{ member_id: number; team_id: number }>(
		db,
		`SELECT x.member_id, x.team_id FROM team_members x JOIN teams t ON t.id = x.team_id JOIN members mb ON mb.id = x.member_id
		 WHERE t.archived = 0 AND mb.active = 1
		 UNION SELECT mb.id, t.id FROM members mb JOIN teams t ON t.kind = 'exec' AND t.archived = 0 WHERE mb.role = 'exec' AND mb.active = 1`
	);
	const map = new Map<number, number[]>();
	for (const r of rows) map.set(r.member_id, [...(map.get(r.member_id) ?? []), r.team_id]);
	return map;
}

export function meetingById(db: D1Database, id: number) {
	return first<MeetingRow>(db, `${MEETING_SELECT} WHERE m.id = ?`, id);
}

/**
 * The visibility clause for a viewer. Execs see everything; their clause still mentions
 * ?1 so every query binds the viewer's id the same way.
 */
export const visible = (viewer: Viewer, clause: string) => (viewer.role === 'exec' ? '(?1 > 0)' : clause);

// ---------- meta ----------

export async function getMeta(db: D1Database, key: string) {
	return (await first<{ value: string }>(db, 'SELECT value FROM meta WHERE key = ?', key))?.value ?? null;
}

export function setMeta(db: D1Database, key: string, value: string) {
	return run(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

/** People for a picker or list on the page: just what it shows. */
export const roster = (people: { id: number; name: string; email: string }[]) => people.map(({ id, name, email }) => ({ id, name, email }));
