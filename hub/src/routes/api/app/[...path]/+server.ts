import { error, json } from '@sveltejs/kit';
import { bearerMember, createLoginCode, endBearerSession, memberForLogin, newSessionToken, useLoginCode } from '$lib/server/auth';
import { BOARD_STATUSES, boardLog, boardTask, boardTaskHref, boardTasks, canMoveBoardTask, type BoardTask } from '$lib/server/tasks';
import { MEETING_EXPECTED, MEETING_SELECT, TASK_SELECT, all, loadViewer, meetingTeams, setTaskStatus, taskById } from '$lib/server/db';
import { loginEmail } from '$lib/server/emails';
import { canCompleteTask, isEmail, str } from '$lib/server/form';
import { sendMail } from '$lib/server/mail';
import { nextTeamMeetings } from '$lib/server/meetings';
import { liveValues } from '$lib/server/website';
import { addDays, todayIn } from '$lib/dates';
import { docTabsToMarkdown, docToPlainText } from '$lib/doc-html';
import { fillLive, hasLive } from '$lib/site';
import { isExec } from '$lib/perm';
import type { Env, Member, MeetingRow, TaskRow, Viewer } from '$lib/types';
import type { RequestHandler } from './$types';

const BOARD_PREFIX = 'board-', PAST_DAYS = 14, AHEAD_DAYS = 120;
const body = async (req: Request): Promise<Record<string, unknown>> => { const b = await req.json().catch(() => ({})); return b && typeof b === 'object' ? (b as Record<string, unknown>) : {}; };
const signInAgain = () => json({ error: 'Sign in again.' }, { status: 401 });
const memberJson = (m: Member) => ({ id: m.id, name: m.name, email: m.email, role: m.role });
const taskJson = (t: TaskRow, appUrl: string) => ({ id: String(t.id), board: false, title: t.title, details: t.details, due_date: t.due_date, due_time: t.due_time, status: t.status, completed_at: t.completed_at, urgent: !!t.urgent, team: t.team_name, meeting: t.meeting_title, assigned_by: t.assigner_name, url: `${appUrl}/tasks/${t.id}` });
const boardJson = (b: BoardTask, appUrl: string) => ({ id: BOARD_PREFIX + b.id, board: true, title: b.title, details: b.details, due_date: b.due_date, due_time: '', status: b.status, completed_at: null, urgent: false, team: b.team_name, meeting: null, assigned_by: null, url: appUrl + boardTaskHref(b.id) });
const meetingJson = (m: MeetingRow, appUrl: string) => ({ id: m.id, kind: m.kind, title: m.title, date: m.date, time: m.time, end_time: m.end_time, location: m.location, doc_url: m.doc_url, agenda: docToPlainText(m.agenda), teams: meetingTeams(m).map((t) => t.name), host: m.host_name ?? null, url: `${appUrl}/meetings/${m.id}` });
const MY_MEETINGS = `${MEETING_SELECT} WHERE m.date BETWEEN ?2 AND ?3 AND (m.kind = 'event' OR EXISTS (SELECT 1 FROM members mb WHERE mb.id = ?1 AND ${MEETING_EXPECTED.replaceAll('?1', 'm.id')})) ORDER BY m.date, m.time, m.id`;

async function setBoardStatus(env: Env, v: Viewer, id: string, status: 'done' | 'open') {
	const db = env.DB;
	const task = await boardTask(db, v.id, id);
	if (!task || !canMoveBoardTask(v, task)) return json({ error: 'Not your task.' }, { status: 404 });
	if (task.status === 'dropped') return json({ error: 'This task was dropped.' }, { status: 409 });
	const next = status === 'done' ? 'done' : task.status === 'done' ? 'open' : task.status;
	if (next !== task.status) {
		const label = BOARD_STATUSES.find(([key]) => key === next)?.[1] ?? next;
		await db.batch([
			db.prepare('UPDATE board_tasks SET status = ?1, version = version + 1 WHERE id = ?2 AND version = ?3').bind(next, task.id, task.version),
			boardLog(db, task.id, v.id, 'moved', label, true)
		]);
	}
	const now = await boardTask(db, v.id, task.id);
	return json({ task: now ? boardJson(now, env.APP_URL) : null });
}

export const GET: RequestHandler = async (e) => {
	if (e.params.path !== 'me') error(404, 'Not found');
	const env = e.locals.env;
	const member = await bearerMember(e);
	if (!member) return signInAgain();
	const viewer = await loadViewer(env.DB, member);
	const exec = isExec(viewer) ? 1 : 0, today = todayIn(env.TIMEZONE), since = addDays(today, -PAST_DAYS);
	const [tasks, board, meetings, teamRows, rosterRows, meetingByTeam, openTaskRows, kbRows, peopleRows] = await Promise.all([
		all<TaskRow>(env.DB, `${TASK_SELECT} WHERE t.assignee_id = ?1 AND (t.status = 'open' OR (t.status = 'done' AND t.completed_at >= ?2)) ORDER BY t.status = 'done', t.due_date, t.id`, member.id, since),
		boardTasks(env.DB, member.id, { assignee: member.id, openOrDoneSince: since }),
		all<MeetingRow>(env.DB, MY_MEETINGS, member.id, since, addDays(today, AHEAD_DAYS)),
		all<{ id: number; name: string; kind: string }>(env.DB, `SELECT t.id, t.name, t.kind FROM teams t LEFT JOIN kb_pages p ON p.team_id = t.id AND p.removed_at = '' WHERE t.archived = 0 AND (t.kind != 'exec' OR ?1 = 1) ORDER BY t.kind = 'project', COALESCE(p.sort, 999999), t.name COLLATE NOCASE`, exec),
		all<{ team_id: number; name: string; role: string; is_lead: number; title: string }>(env.DB, `SELECT tm.team_id, m.name, m.role, tm.is_lead, COALESCE(tm.title, '') AS title FROM team_members tm JOIN members m ON m.id = tm.member_id WHERE m.active = 1 ORDER BY m.role = 'exec' DESC, tm.is_lead DESC, tm.title = '', m.name COLLATE NOCASE`),
		nextTeamMeetings(env.DB, env.TIMEZONE),
		all<{ team_id: number; n: number }>(env.DB, `SELECT team_id, SUM(n) AS n FROM (SELECT team_id, COUNT(*) AS n FROM tasks WHERE status = 'open' AND team_id IS NOT NULL GROUP BY team_id UNION ALL SELECT team_id, COUNT(*) AS n FROM board_tasks WHERE status IN ('open', 'in_progress') GROUP BY team_id) GROUP BY team_id`),
		all<{ id: number; slug: string; title: string; area: string; team_id: number | null; body: string | null; edited_at: string | null }>(env.DB, `SELECT p.id, p.slug, p.title, p.area, p.team_id, (SELECT body FROM kb_versions WHERE page_id = p.id ORDER BY id DESC LIMIT 1) AS body, (SELECT max(edited_at) FROM kb_versions WHERE page_id = p.id) AS edited_at FROM kb_pages p LEFT JOIN teams t ON t.id = p.team_id WHERE p.removed_at = '' AND (p.audience = 'members' OR ?1 = 1) AND (p.team_id IS NULL OR (t.archived = 0 AND (t.kind != 'exec' OR ?1 = 1))) ORDER BY p.sort, p.title`, exec),
		all<{ id: number; name: string; role: string; title: string; major: string; teams: string | null }>(env.DB, `SELECT m.id, m.name, m.role, COALESCE(m.title, '') AS title, COALESCE(m.major, '') AS major, (SELECT group_concat(t.name, ', ') FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.member_id = m.id AND t.archived = 0 AND (t.kind != 'exec' OR ?1 = 1)) AS teams FROM members m WHERE m.active = 1 ORDER BY m.role = 'exec' DESC, m.name COLLATE NOCASE`, exec)
	]);
	const rosterByTeam = new Map<number, { name: string; role: string }[]>();
	for (const r of rosterRows) (rosterByTeam.get(r.team_id) ?? rosterByTeam.set(r.team_id, []).get(r.team_id)!).push({ name: r.name, role: r.role === 'exec' ? 'Head' : r.is_lead ? 'Lead' : r.title || 'Member' });
	const openCount = new Map(openTaskRows.map((r) => [r.team_id, r.n]));
	const live = kbRows.some((r) => hasLive(r.body) || r.team_id != null) ? await liveValues(env.DB).catch(() => ({} as Record<string, string>)) : {};
	return json({
		member: memberJson(member), today, timezone: env.TIMEZONE, app_url: env.APP_URL,
		tasks: [...tasks.map((t) => taskJson(t, env.APP_URL)), ...board.filter((b) => b.status !== 'dropped').map((b) => boardJson(b, env.APP_URL))].sort((a, b) => Number(a.status === 'done') - Number(b.status === 'done') || a.due_date.localeCompare(b.due_date)),
		meetings: meetings.map((m) => meetingJson(m, env.APP_URL)),
		teams: teamRows.map((t) => ({ id: t.id, name: t.name, kind: t.kind, is_member: viewer.teamIds.has(t.id) || (t.kind === 'exec' && isExec(viewer)), meeting: meetingByTeam.get(t.id) ?? '', open_tasks: openCount.get(t.id) ?? 0, members: rosterByTeam.get(t.id) ?? [] })),
		handbook: kbRows.map((r) => {
			const raw = docTabsToMarkdown(r.body?.trim() ?? ''), overview = r.team_id != null && !raw.includes(`{{team_overview:${r.team_id}}}`) ? live[`team_overview:${r.team_id}`] ?? '' : '';
			return { id: r.id, slug: r.slug, title: r.title, area: r.area || 'General', body: [overview, raw ? fillLive(raw, live) : ''].filter(Boolean).join('\n\n'), edited_at: r.edited_at ?? '' };
		}).filter((d) => d.body.length > 0),
		people: peopleRows.map((p) => ({ id: p.id, name: p.name, role: p.role, title: p.title, major: p.major, teams: p.teams ?? '' }))
	});
};

export const POST: RequestHandler = async (e) => {
	const env = e.locals.env, p = e.params.path;
	if (p === 'code') {
		const email = str((await body(e.request)).email, 200).toLowerCase();
		let devCode: string | undefined;
		if (isEmail(email)) {
			const member = await memberForLogin(env, email);
			const code = member && (await createLoginCode(env, member));
			if (member && code) {
				await sendMail(env, { to: { name: member.name, email: member.email }, kind: 'login', ...loginEmail(member.name, code, env.APP_URL) });
				if (env.DEV_MODE) devCode = code;
			}
		}
		return json({ ok: true, ...(devCode ? { dev_code: devCode } : {}) });
	}
	if (p === 'session') {
		const b = await body(e.request);
		const member = await useLoginCode(env, str(b.email, 200).toLowerCase(), str(b.code, 20).replace(/\s/g, ''));
		if (!member) return json({ error: 'That code is wrong or has expired. Check your latest email, or send a new code.' }, { status: 401 });
		const { token, expires } = await newSessionToken(env, member.id);
		return json({ token, expires_at: expires.toISOString(), member: memberJson(member) });
	}
	if (p === 'logout') { await endBearerSession(e); return json({ ok: true }); }
	const m = /^tasks\/([^/]+)\/status$/.exec(p);
	if (m) {
		const member = await bearerMember(e);
		if (!member) return signInAgain();
		const v = await loadViewer(env.DB, member);
		const status = str((await body(e.request)).status);
		if (status !== 'done' && status !== 'open') return json({ error: 'Say done or open.' }, { status: 400 });
		const raw = decodeURIComponent(m[1]);
		if (raw.startsWith(BOARD_PREFIX)) return setBoardStatus(env, v, raw.slice(BOARD_PREFIX.length), status);
		const id = Number(raw), task = Number.isInteger(id) ? await taskById(env.DB, id) : null;
		if (!task || !canCompleteTask(v, task)) return json({ error: 'Not your task.' }, { status: 404 });
		if (task.status === 'dropped') return json({ error: 'This task was dropped.' }, { status: 409 });
		if (task.status !== status) await setTaskStatus(env.DB, task.id, status, v.id, 'From the iPhone app');
		const now = await taskById(env.DB, task.id);
		return json({ task: now ? taskJson(now, env.APP_URL) : null });
	}
	error(404, 'Not found');
};
