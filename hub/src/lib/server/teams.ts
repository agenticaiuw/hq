import { error, redirect } from '@sveltejs/kit';
import { addDays, todayIn } from '../dates.ts';
import { canRunBusiness, isExec } from '../perm.ts';
import { fillLive, hasLive } from '../site.ts';
import { foldDaily } from '../tasks.ts';
import type { Env, LibraryItem, MeetingRow, Member, Role, RosterMember, Subteam, TaskRow, Team, Viewer } from '../types.ts';
import { DEFAULT_CLUB_NEEDS_DESCRIPTION, DEFAULT_CLUB_NEEDS_TITLE, defaultQuestions, MAJORS, OUTREACH_LABEL, type Answers, type BoardPerson, type ClubNeedsForm, type SurveyQuestion } from '../ui.ts';
import { all, BUSINESS_TEAM, first, groupStats, MEETING_SELECT, MEETING_VISIBLE, memberByEmail, nowIso, run, TASK_COUNT, TASK_ON_TEAM, TASK_SELECT, TASK_VISIBLE, visible as canSee } from './db.ts';
import { activeDecisionsForTeam } from './decisions.ts';
import { teamGithubItems } from './integrations.ts';
import { canRemoveFile, type ClubFile } from './files.ts';
import { id, isEmail, isHttpUrl } from './form.ts';
import { loadKbConfig } from './kb-structure.ts';
import { canEdit as canEditPage, canRead, commitLog, latestVersion, teamDocuments, teamPage, valuesFromSections } from './knowledge.ts';
import { clubNow, MEETING_HOME_SELECT, notOver } from './meetings.ts';
import { contactsSection } from './outreach.ts';
import { boardTasks } from './tasks.ts';
import { siteFeed } from './website.ts';

export const ALL_LEADS_SLUG = 'all-leads', ALL_LEADS_PATH = '/teams/leads';
export const onAllLeads = async (db: D1Database, v: Pick<Viewer, 'id' | 'role'>) =>
	v.role === 'exec' || !!(await first(db, 'SELECT 1 FROM all_lead_attendees WHERE member_id = ?', v.id));

export type AllLeadsMember = { id: number; name: string; role: Role; available_hours: number | null; leads: string };
export const allLeadsRoster = (db: D1Database) =>
	all<AllLeadsMember>(db, `SELECT m.id, m.name, m.role, m.available_hours, COALESCE((SELECT group_concat(name, ', ') FROM (SELECT t.name FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.member_id = m.id AND tm.is_lead = 1 AND t.archived = 0 AND m.role != 'exec' ORDER BY t.name COLLATE NOCASE)), '') AS leads FROM members m WHERE m.id IN (SELECT member_id FROM all_lead_attendees) ORDER BY m.role = 'exec' DESC, m.name COLLATE NOCASE`);

export const teamRoster = (db: D1Database, team: number) =>
	all<RosterMember>(
		db,
		"SELECT m.id, m.name, m.email, m.role, m.available_hours, COALESCE(m.title, '') AS club_title, COALESCE(m.is_owner, 0) AS is_owner, tm.is_lead, tm.title, tm.can_manage_page FROM team_members tm JOIN members m ON m.id = tm.member_id WHERE tm.team_id = ? AND m.active = 1 ORDER BY m.role = 'exec' DESC, tm.is_lead DESC, tm.title = '', m.name COLLATE NOCASE",
		team
	).catch(() =>
		all<RosterMember>(
			db,
			"SELECT m.id, m.name, m.email, m.role, m.available_hours, COALESCE(m.title, '') AS club_title, tm.is_lead, tm.title, tm.can_manage_page FROM team_members tm JOIN members m ON m.id = tm.member_id WHERE tm.team_id = ? AND m.active = 1 ORDER BY m.role = 'exec' DESC, tm.is_lead DESC, tm.title = '', m.name COLLATE NOCASE",
			team
		)
	);

export const teamSubteams = (db: D1Database, team: number) =>
	all<Subteam>(db, 'SELECT * FROM subteams WHERE team_id = ? ORDER BY archived, name COLLATE NOCASE', team);

export async function teamStructure(db: D1Database, teamId: number) {
	const [members, subteams, subRoster] = await Promise.all([
		teamRoster(db, teamId),
		teamSubteams(db, teamId).catch(() => [] as Subteam[]),
		all<{ subteam_id: number; member_id: number }>(db, 'SELECT subteam_id, member_id FROM subteam_members WHERE team_id = ?', teamId).catch(() => [])
	]);
	return { members, subteams: subteams.filter((s) => !s.archived), subRoster };
}

export const canManagePage = async (db: D1Database, viewer: Viewer, team: number) =>
	isExec(viewer) || !!(await first(db, 'SELECT 1 FROM team_members WHERE team_id = ? AND member_id = ? AND can_manage_page = 1', team, viewer.id));

export function teamLibrary(db: D1Database, viewer: Viewer, team: number) {
	const access = `(?3 = 1 OR m.created_by = ?1 OR ${MEETING_VISIBLE} OR EXISTS (SELECT 1 FROM team_members lead JOIN meeting_teams mt ON mt.team_id = lead.team_id WHERE mt.meeting_id = m.id AND lead.member_id = ?1 AND lead.is_lead = 1))`;
	const teamMatch = '(m.team_id = ?2 OR EXISTS (SELECT 1 FROM meeting_teams mt WHERE mt.meeting_id = m.id AND mt.team_id = ?2))';
	return all<LibraryItem>(
		db,
		`SELECT f.id, m.id AS meeting_id, m.title AS meeting_title, m.created_by AS creator_id, creator.name AS creator_name, f.author_id, author.name AS author_name, COALESCE(f.display_name, f.name) AS name, f.name AS original_name, NULL AS url FROM meeting_attachments f JOIN meetings m ON m.id = f.meeting_id LEFT JOIN members creator ON creator.id = m.created_by LEFT JOIN members author ON author.id = f.author_id WHERE f.removed = 0 AND ${teamMatch} AND ${access}
		 UNION ALL SELECT l.id, m.id, m.title, m.created_by, creator.name, l.author_id, author.name, l.name, l.name, l.url FROM meeting_library_links l JOIN meetings m ON m.id = l.meeting_id LEFT JOIN members creator ON creator.id = m.created_by LEFT JOIN members author ON author.id = l.author_id WHERE l.removed = 0 AND ${teamMatch} AND ${access}
		 ORDER BY 3 COLLATE NOCASE, 8 COLLATE NOCASE`,
		viewer.id, team, viewer.role === 'exec' ? 1 : 0
	);
}

export type BoardRow = Member & BoardPerson & { team_roles_json?: string | null };
export const BOARD_SQL = `
	SELECT m.*,
		(SELECT ${TASK_COUNT} FROM tasks t WHERE t.assignee_id = m.id AND t.status = 'open') AS open,
		(SELECT ${TASK_COUNT} FROM tasks t WHERE t.assignee_id = m.id AND t.status = 'open' AND t.due_date < ?1) AS overdue,
		(SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = m.id AND t.status = 'done') AS done,
		(SELECT COUNT(*) FROM tasks t WHERE t.assignee_id = m.id AND t.status = 'done' AND t.completed_at < strftime('%Y-%m-%dT%H:%M:%fZ', t.due_date, '+1 day', '+6 hours')) AS on_time,
		(SELECT COUNT(*) FROM attendance a JOIN meetings mt ON mt.id = a.meeting_id WHERE a.member_id = m.id AND mt.kind = 'meeting') AS marked,
		(SELECT COUNT(*) FROM attendance a JOIN meetings mt ON mt.id = a.meeting_id WHERE a.member_id = m.id AND mt.kind = 'meeting' AND a.status IN ('present', 'late')) AS attended,
		(SELECT COUNT(*) FROM attendance a JOIN meetings mt ON mt.id = a.meeting_id WHERE a.member_id = m.id AND mt.kind = 'meeting' AND a.status = 'excused') AS excused,
		(SELECT group_concat(tm.name, ', ') FROM team_members x JOIN teams tm ON tm.id = x.team_id WHERE x.member_id = m.id AND tm.archived = 0) AS team_names,
		EXISTS(SELECT 1 FROM team_members x JOIN teams tm ON tm.id = x.team_id WHERE x.member_id = m.id AND x.is_lead = 1 AND tm.archived = 0) AS is_lead,
		(SELECT json_group_array(json_object('team_id', tm.id, 'team_name', tm.name, 'team_kind', tm.kind, 'is_lead', x.is_lead, 'title', x.title)) FROM team_members x JOIN teams tm ON tm.id = x.team_id WHERE x.member_id = m.id AND tm.archived = 0) AS team_roles_json
	FROM members m`;

function parseTeamRoles(raw?: string | null) {
	try {
		const list = JSON.parse(raw ?? '[]');
		if (!Array.isArray(list)) return [];
		return list
			.filter((x) => x && typeof x.team_id === 'number')
			.sort((a, b) => Number(b.team_kind === 'exec') - Number(a.team_kind === 'exec') || Number(b.is_lead) - Number(a.is_lead) || String(a.team_name).localeCompare(String(b.team_name)));
	} catch {
		return [];
	}
}

export const boardPerson = (r: BoardRow): BoardPerson => ({
	id: r.id, name: r.name, email: r.email, role: r.role, title: r.title, major: r.major, active: r.active, is_owner: r.is_owner,
	team_names: r.team_names, is_lead: Number(r.is_lead ?? 0), team_roles: parseTeamRoles(r.team_roles_json),
	open: r.open, overdue: r.overdue, done: r.done, on_time: r.on_time, marked: r.marked, attended: r.attended, excused: r.excused
});

export async function addPerson(db: D1Database, name: string, email: string, allowExecReactivate = false) {
	const clean = email.trim().toLowerCase();
	if (!name.trim() || !isEmail(clean)) return null;
	const guard = allowExecReactivate ? 'members.is_owner = 0' : "members.is_owner = 0 AND members.role = 'member'";
	await run(db, `INSERT INTO members (name, email, role) VALUES (?, ?, 'member') ON CONFLICT(email) DO UPDATE SET active = 1 WHERE ${guard}`, name.trim().slice(0, 100), clean.slice(0, 200));
	const row = await memberByEmail(db, clean);
	return row && (row.active || allowExecReactivate) ? row.id : null;
}

export async function addToTeam(db: D1Database, teamId: number, memberId: number, lead = false) {
	const was = await all(db, 'SELECT 1 FROM team_members WHERE team_id = ? AND member_id = ?', teamId, memberId);
	await run(db, 'INSERT INTO team_members (team_id, member_id, is_lead) VALUES (?, ?, ?) ON CONFLICT(team_id, member_id) DO UPDATE SET is_lead = excluded.is_lead', teamId, memberId, lead ? 1 : 0);
	return !was.length;
}

/** Permanently removes a member from the Hub, clearing non-cascading FKs while preserving club history and board cards. */
export async function deletePerson(db: D1Database, memberId: number, actorId: number): Promise<void> {
	const steps: [string, unknown[]][] = [
		['UPDATE tasks SET club_needs_response = NULL WHERE club_needs_response = ?', [memberId]],
		['DELETE FROM club_needs_responses WHERE member_id = ?', [memberId]],
		['DELETE FROM tasks WHERE assignee_id = ?', [memberId]],
		['UPDATE tasks SET assigned_by = NULL WHERE assigned_by = ?', [memberId]],
		['UPDATE task_activity SET member_id = NULL WHERE member_id = ?', [memberId]],
		['UPDATE board_tasks SET created_by = ? WHERE created_by = ?', [actorId, memberId]],
		['DELETE FROM board_task_reminders WHERE member_id = ?', [memberId]],
		['DELETE FROM board_task_activity WHERE member_id = ?', [memberId]],
		['UPDATE meetings SET created_by = NULL WHERE created_by = ?', [memberId]],
		['UPDATE forms SET created_by = NULL WHERE created_by = ?', [memberId]],
		['UPDATE archived_site_content_versions SET edited_by = NULL WHERE edited_by = ?', [memberId]],
		['UPDATE decisions SET owner_id = CASE WHEN owner_id = ?1 THEN NULL ELSE owner_id END, decided_by = CASE WHEN decided_by = ?1 THEN NULL ELSE decided_by END, created_by = CASE WHEN created_by = ?1 THEN NULL ELSE created_by END WHERE owner_id = ?1 OR decided_by = ?1 OR created_by = ?1', [memberId]],
		['UPDATE decision_history SET changed_by = NULL WHERE changed_by = ?', [memberId]],
		['UPDATE kb_structure_revisions SET edited_by = NULL WHERE edited_by = ?', [memberId]],
		['DELETE FROM member_passkeys WHERE member_id = ?', [memberId]],
		['DELETE FROM passkey_challenges WHERE member_id = ?', [memberId]]
	];
	for (const [sql, params] of steps) {
		try {
			await db.prepare(sql).bind(...params).run();
		} catch (e) {
			if (!/no such table/i.test(String(e))) throw e;
		}
	}
	await run(db, 'DELETE FROM members WHERE id = ? AND is_owner = 0', memberId);
}

export const teamBack = (_request: Request, teamId: number | null, tab?: string) => (teamId ? `/teams/${teamId}?${tab ? `tab=${tab}&` : ''}ok=saved` : '/?ok=saved');

export type JoinTeam = { id: number; name: string };
export type Booking = { name: string; url: string };
export type JoinSite = { teams: Record<string, unknown>; board: Record<string, unknown> };
export type SignupRow = { name: string; major: string; created_at: string };

const plain = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const asList = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

export function headBookings(team: { id: number; name: string }, site: JoinSite): Booking[] {
	const item = asList(site.teams.items).find((t) => Number(t.team) === team.id) ?? asList(site.teams.items).find((t) => [t.short, t.name].some((n) => plain(n) === plain(team.name)));
	const key = plain(item?.k);
	return asList(site.board.members)
		.filter((m) => (key ? plain(m.subteam) === key : plain(m.leads) === plain(team.name)) && isHttpUrl(String(m.officeHours ?? '')))
		.map((m) => ({ name: String(m.name ?? '').trim(), url: String(m.officeHours) }));
}

export const joinTeams = (db: D1Database) => all<JoinTeam>(db, "SELECT id, name FROM teams WHERE kind = 'project' AND archived = 0 ORDER BY name COLLATE NOCASE");

export async function addSignup(db: D1Database, site: JoinSite, name: string, major: string, teamId: number | null, now = new Date()) {
	if (!name || !MAJORS.includes(major) || !teamId) return { error: 'missing' as const };
	const team = await first<{ id: number; name: string; cal_url: string | null }>(db, "SELECT id, name, cal_url FROM teams WHERE id = ? AND kind = 'project' AND archived = 0", teamId);
	if (!team) return { error: 'missing' as const };
	const recent = await first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM team_signups WHERE created_at >= ?', new Date(now.getTime() - 10 * 60_000).toISOString());
	if ((recent?.n ?? 0) >= 30) return { error: 'busy' as const };
	await run(db, 'INSERT INTO team_signups (name, major, team_id) VALUES (?, ?, ?)', name, major, team.id);
	const heads = await all<{ name: string }>(db, "SELECT m.name FROM team_members tm JOIN members m ON m.id = tm.member_id WHERE tm.team_id = ? AND m.active = 1 AND m.role = 'exec' ORDER BY m.name COLLATE NOCASE", team.id);
	const bookings = headBookings(team, site);
	if (!bookings.length && team.cal_url && isHttpUrl(team.cal_url)) bookings.push({ name: '', url: team.cal_url });
	return { team: team.name, bookings, heads: heads.map((h) => h.name) };
}

export const teamSignups = (db: D1Database, team: number) => all<SignupRow>(db, 'SELECT name, major, created_at FROM team_signups WHERE team_id = ? ORDER BY created_at DESC LIMIT 200', team);

const VALID_QID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SKIP_GH = new Set(['n/a', 'na', 'none', 'no', 'idk', '-', 'null', 'tbd']);

export function parseSurveyQuestions(raw: unknown): SurveyQuestion[] {
	if (!Array.isArray(raw)) return [];
	const used = new Set<string>(), out: SurveyQuestion[] = [];
	for (const item of raw) {
		if (!item || typeof item !== 'object') continue;
		const obj = item as Record<string, unknown>, label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 300) : '';
		if (!label) continue;
		const rawId = typeof obj.id === 'string' ? obj.id.trim().toLowerCase() : '';
		let qid = VALID_QID.test(rawId) && !used.has(rawId) ? rawId : '';
		while (!qid || used.has(qid)) qid = `q${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`;
		used.add(qid);
		out.push({ id: qid, label, long: Boolean(obj.long), required: obj.required === undefined ? true : Boolean(obj.required) });
		if (out.length >= 30) break;
	}
	return out;
}

export async function loadClubNeedsForm(db: D1Database): Promise<ClubNeedsForm> {
	const row = await first<{ title: string; description: string; questions: string }>(db, 'SELECT title, description, questions FROM club_needs_form WHERE id = 1').catch(() => null);
	if (!row) return { title: DEFAULT_CLUB_NEEDS_TITLE, description: DEFAULT_CLUB_NEEDS_DESCRIPTION, questions: defaultQuestions.map((q) => ({ ...q })) };
	let parsed: SurveyQuestion[] = [];
	try { parsed = parseSurveyQuestions(JSON.parse(row.questions)); } catch {}
	return { title: row.title.trim() || DEFAULT_CLUB_NEEDS_TITLE, description: row.description.trim(), questions: parsed.length ? parsed : defaultQuestions.map((q) => ({ ...q })) };
}

export const saveClubNeedsForm = (db: D1Database, form: ClubNeedsForm, editedBy: number) =>
	run(db, 'INSERT INTO club_needs_form (id, title, description, questions, updated_by, updated_at) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET title = excluded.title, description = excluded.description, questions = excluded.questions, updated_by = excluded.updated_by, updated_at = excluded.updated_at', form.title, form.description, JSON.stringify(form.questions), editedBy, nowIso());

export async function readSurveyResponse(db: D1Database, viewer: Viewer, member: number) {
	if (member !== viewer.id && !canRunBusiness(viewer)) error(404, 'Response not found');
	const row = await first<{ name: string; answers: string; updated_at: string }>(db, 'SELECT m.name, r.answers, r.updated_at FROM club_needs_responses r JOIN members m ON m.id = r.member_id WHERE r.member_id = ?', member);
	return row && { name: row.name, updated: row.updated_at, answers: JSON.parse(row.answers) as Answers };
}

export function parseGithubHandle(raw: string): string | null {
	const t = raw.trim();
	if (!t || SKIP_GH.has(t.toLowerCase())) return null;
	const clean = t.replace(/^@/, '').replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/[/?#\s].*$/, '').trim();
	return clean && !SKIP_GH.has(clean.toLowerCase()) && /^[A-Za-z0-9-]{1,39}$/.test(clean) ? clean : null;
}

export function parseWeeklyHours(raw: string): number | null {
	const t = raw.trim();
	if (!t) return null;
	const range = t.match(/(\d+(?:\.\d+)?)\s*(?:-|–|—|\bto\b)\s*(\d+(?:\.\d+)?)/i);
	const value = range ? (Number(range[1]) + Number(range[2])) / 2 : Number(t.match(/(\d+(?:\.\d+)?)/)?.[1]);
	return Number.isFinite(value) && value >= 0 && value <= 168 ? Math.round(value * 2) / 2 : null;
}

export function extractProfileSync(questions: SurveyQuestion[], answers: Answers) {
	const githubQ = questions.find((q) => q.id === 'github' || /\bgithub\b/i.test(q.label));
	const hoursQ = questions.find((q) => q.id === 'hours' || /\bhours?\b/i.test(q.label));
	return { github: githubQ ? parseGithubHandle(answers[githubQ.id] ?? '') : null, availableHours: hoursQ ? parseWeeklyHours(answers[hoursQ.id] ?? '') : null };
}

export type TeamTab = 'docs' | 'tasks' | 'meetings' | 'files' | 'members' | 'contacts' | 'mentions';
const TEAM_TABS: TeamTab[] = ['docs', 'tasks', 'meetings', 'files', 'members', 'contacts', 'mentions'];

async function teamAbout(env: Env, v: Viewer, team: Pick<Team, 'id' | 'kind'>) {
	const db = env.DB;
	const [{ sections }, candidate] = await Promise.all([siteFeed(db), teamPage(db, team.id)]);
	const page = candidate && canRead(v, candidate) ? candidate : null, site = sections.teams;
	const items = (Array.isArray(site.items) ? site.items : []) as { team?: unknown; k?: unknown; line?: unknown; goals?: unknown; code?: unknown }[];
	const item = items.find((i) => Number(i.team) === team.id);
	const [latest, commits] = page ? await Promise.all([latestVersion(db, page.id), commitLog(db, env.APP_SECRET, page.id)]) : [null, []];
	const body = latest?.body ?? '', live = valuesFromSections(sections);
	const pageEditable = page ? await canEditPage(db, v, page) : isExec(v) || v.leadOf.has(team.id);
	return {
		bookings: headBookings({ id: team.id, name: '' }, { teams: site, board: sections.board }),
		k: typeof item?.k === 'string' ? item.k : '', line: typeof item?.line === 'string' ? item.line : '',
		goals: Array.isArray(item?.goals) ? item.goals.filter((g): g is string => typeof g === 'string' && !!g.trim()) : [],
		code: Array.isArray(item?.code) ? item.code.filter((c): c is string => typeof c === 'string' && !!c.trim()) : [],
		goalsLabel: typeof site.goalsLabel === 'string' && site.goalsLabel ? site.goalsLabel : 'Goals',
		codeLabel: typeof site.codeLabel === 'string' && site.codeLabel ? site.codeLabel : 'Code',
		repoHref: typeof sections.project?.repoHref === 'string' ? sections.project.repoHref.trim().replace(/\/$/, '') : '',
		overviewInDocument: body.includes(`{{team_overview:${team.id}}}`), website: !!item,
		canEditWebsite: team.kind === 'project' && (canRunBusiness(v) || pageEditable),
		page: page ? { id: page.id, slug: page.slug, title: page.title, body: hasLive(body) ? fillLive(body, live) : body, rawBody: pageEditable ? body : '', latestId: latest?.id ?? 0, edited_at: latest?.edited_at ?? null, editor: latest?.name ?? null } : null,
		live, commits, pageEditable
	};
}

export async function loadTeamPage(env: Env, v: Viewer, url: URL, teamParam: string, subteamParam?: string) {
	const db = env.DB, team = await first<Team>(db, 'SELECT * FROM teams WHERE id = ?', id(teamParam));
	if (!team || (team.kind === 'exec' && !isExec(v))) error(404, 'Not found');
	const root = `/teams/${team.id}`, { date: today, time: nowTime } = clubNow(env.TIMEZONE);
	const [members, subteams] = await Promise.all([teamRoster(db, team.id), teamSubteams(db, team.id)]);
	const editable = isExec(v) || members.some((m) => m.id === v.id && m.can_manage_page);
	const visible = subteams.filter((s) => !s.archived || editable), legacySubteam = url.searchParams.get('subteam');
	if (!subteamParam && legacySubteam && id(legacySubteam)) redirect(303, `${root}/subteams/${id(legacySubteam)}`);
	const selected = subteamParam ? visible.find((s) => s.id === id(subteamParam)) : undefined;
	if (subteamParam && !selected) error(404, 'Not found');
	const selectedIds = selected ? [selected.id] : [], meetingsOn = `m.id IN (SELECT meeting_id FROM meeting_teams WHERE team_id = ?2) AND ${canSee(v, MEETING_VISIBLE)}`;
	const manager = isExec(v) || v.leadOf.has(team.id);
	const canAddMember = !team.archived && (isExec(v) || (team.kind === 'project' && v.leadOf.has(team.id)));
	const canUploadFile = !team.archived && (isExec(v) || v.teamIds.has(team.id));
	const isBusinessTeam = team.is_business !== undefined ? !!team.is_business : team.name === BUSINESS_TEAM;
	const showClubNeeds = !selected && (team.kind === 'exec' || isBusinessTeam), canSeeBusinessTools = canRunBusiness(v);

	const [tasks, everyDay, subRoster, library, upcoming, recent, contacts, signups, rawTeamFiles, rawTeamFolders, availablePeople, clubNeedsRow, clubNeedsForm, decisions, githubItems, about, teamDocs, kbConfig] = await Promise.all([
		boardTasks(db, v.id, { team: team.id, subteams: selectedIds }),
		selectedIds.length ? Promise.resolve([]) : all<TaskRow>(db, `${TASK_SELECT} WHERE ${TASK_ON_TEAM(2)} AND ${canSee(v, TASK_VISIBLE)} AND COALESCE(t.club_needs_form, 0) = 0 AND (t.status = 'open' OR t.completed_at >= ?3) ORDER BY t.due_date, t.id LIMIT 300`, v.id, team.id, addDays(today, -30)),
		all<{ subteam_id: number; member_id: number }>(db, 'SELECT subteam_id, member_id FROM subteam_members WHERE team_id = ?', team.id),
		teamLibrary(db, v, team.id),
		selected ? Promise.resolve([]) : all<MeetingRow>(db, `${MEETING_HOME_SELECT} WHERE ${meetingsOn} AND ${notOver('m', '?3', '?4')} ORDER BY m.date, m.time LIMIT 10`, v.id, team.id, today, nowTime),
		selected ? Promise.resolve([]) : all<MeetingRow>(db, `${MEETING_HOME_SELECT} WHERE ${meetingsOn} AND NOT ${notOver('m', '?3', '?4')} ORDER BY m.date DESC, m.time DESC LIMIT 5`, v.id, team.id, today, nowTime),
		!selected && isBusinessTeam && canSeeBusinessTools ? contactsSection(db, url) : Promise.resolve(null),
		!selected && manager && team.kind === 'project' ? teamSignups(db, team.id) : Promise.resolve([]),
		selected ? Promise.resolve([]) : all<ClubFile>(db, `SELECT f.key, f.name, f.media_type, f.size, f.updated_at, f.team_id, t.name AS team_name, t.kind AS team_kind, f.uploaded_by, up.name AS uploader, f.removed_at, rm.name AS remover, COALESCE(f.folder, '') AS folder, COALESCE(f.taken_at, '') AS taken_at, COALESCE(f.photo_group, '') AS photo_group FROM club_files f LEFT JOIN teams t ON t.id = f.team_id LEFT JOIN members up ON up.id = f.uploaded_by LEFT JOIN members rm ON rm.id = f.removed_by WHERE f.team_id = ? AND f.removed_at = '' ORDER BY COALESCE(NULLIF(f.taken_at, ''), f.updated_at) DESC, f.name COLLATE NOCASE`, team.id).catch(() => []),
		selected ? Promise.resolve([]) : all<{ name: string }>(db, 'SELECT name FROM team_file_folders WHERE team_id = ? ORDER BY name COLLATE NOCASE', team.id).catch(() => []),
		!selected && canAddMember ? all<{ id: number; name: string; email: string }>(db, 'SELECT id, name, email FROM members WHERE active = 1 AND id NOT IN (SELECT member_id FROM team_members WHERE team_id = ?) ORDER BY name COLLATE NOCASE', team.id) : Promise.resolve([]),
		showClubNeeds && canSeeBusinessTools ? first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM club_needs_responses').catch(() => null) : Promise.resolve(null),
		showClubNeeds ? loadClubNeedsForm(db) : Promise.resolve(null),
		selected ? Promise.resolve([]) : activeDecisionsForTeam(db, v, team.id),
		selected ? Promise.resolve([]) : teamGithubItems(db, team.id, 6),
		selected ? Promise.resolve(null) : teamAbout(env, v, team),
		selected ? Promise.resolve([]) : teamDocuments(db, v, team.id),
		selected ? Promise.resolve(null) : loadKbConfig(db).catch(() => null)
	]);

	const legacy = foldDaily(everyDay), q = (key: string) => url.searchParams.get(key) ?? '', requestedTab = q('tab') as TeamTab;
	const hasContactFilter = ['contact_q', 'contact_status', 'contact_scope', 'contact_kind', 'contact_view'].some((k) => q(k));
	const hasLibraryFilter = ['library_type', 'library_person', 'library_creator', 'library_meeting', 'library_group'].some((k) => q(k));
	let tab: TeamTab = TEAM_TABS.includes(requestedTab) ? requestedTab : hasContactFilter && contacts ? 'contacts' : hasLibraryFilter ? 'files' : 'docs';
	if (tab === 'contacts' && !contacts) tab = 'docs';
	const groups = selected ? new Map<number, { total: number; done: number }>() : await groupStats(db, legacy);
	if (!selected && !team.archived && q('edit') === '1' && about?.pageEditable) redirect(303, about.page ? `/handbook/${about.page.slug}?edit` : `${root}/context`);

	const teamFiles = rawTeamFiles.map((f) => ({ key: f.key, name: f.name, media_type: f.media_type, size: f.size, updated_at: f.updated_at, uploader: f.uploader, folder: f.folder ?? '', taken_at: f.taken_at ?? '', photo_group: f.photo_group ?? '', canRemove: canRemoveFile(v, f) }));
	const teamFolders = [...new Set([...rawTeamFolders.map((r) => r.name), ...teamFiles.map((f) => f.folder).filter(Boolean)])].sort((a, b) => a.localeCompare(b));
	const activeFolder = q('folder').trim();
	return {
		title: selected?.name ?? (tab === 'contacts' ? `${OUTREACH_LABEL} · ${team.name}` : team.name), active: 'teams' as const, zone: env.TIMEZONE, today, root,
		back: selected ? `${root}/subteams/${selected.id}` : `${root}?tab=${tab}`, tab,
		team: { id: team.id, name: team.name, kind: team.kind, archived: team.archived, discord_url: team.discord_url ?? '', github_url: team.github_url ?? '', cal_url: team.cal_url ?? '' },
		about, members: editable || manager ? members : members.map((m) => ({ ...m, email: '' })),
		availablePeople, canAddMember, subteams: visible, selected: selected ?? null, selectedIds, subRoster, editable, manager,
		canCreate: !team.archived && !selected?.archived && (isExec(v) || v.teamIds.has(team.id)), canUploadFile,
		onTeam: !selected && !team.archived && (team.kind === 'exec' || v.teamIds.has(team.id)),
		tasks, legacy, groups, teamFiles, teamFolders, activeFolder: teamFolders.includes(activeFolder) ? activeFolder : '', library,
		teamDocs, kbAreas: kbConfig?.sectionOrder ?? ['Project & teams'],
		libraryFilters: { type: q('library_type'), person: q('library_person'), creator: q('library_creator'), meeting: q('library_meeting'), group: q('library_group') },
		upcoming, recent, decisions, githubItems, contacts,
		clubNeedsSurvey: showClubNeeds ? { title: clubNeedsForm?.title ?? 'Club Needs Survey', responseCount: canSeeBusinessTools ? (clubNeedsRow?.n ?? 0) : null } : null,
		signups: signups.map((s) => ({ name: s.name, major: s.major, day: todayIn(env.TIMEZONE, new Date(s.created_at)) })),
		resources: ([['Discord', team.discord_url], ['GitHub', team.github_url]] as [string, string | undefined][]).filter((p): p is [string, string] => !!p[1] && isHttpUrl(p[1])),
		due: addDays(today, 7),
		assignedPeople: new Set(!selectedIds.length && v.teamIds.has(team.id) ? [v.id] : []),
		assignedSubteams: new Set(manager ? selectedIds : [])
	};
}

export type TeamPageData = Awaited<ReturnType<typeof loadTeamPage>>;
