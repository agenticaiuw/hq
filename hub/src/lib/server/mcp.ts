// Stateless MCP (Model Context Protocol) JSON-RPC 2.0 server for the Agentic AI UW Hub.
// Runs as an authenticated roster member (Bearer session token) enforcing web app permissions.
import { agendaDocument } from '../meetings.ts';
import { boardTaskHref, DEFAULT_TASK_REMINDERS_STR, type BoardTask } from '../tasks.ts';
import { addDays, isDate, isTime, todayIn } from '../dates.ts';
import { computeVoteStats, normalizeScope } from '../decisions.ts';
import { canAssign, canCompleteTask, canEditMeeting, canRunBusiness, canSeeTask, isExec, isOwner } from '../perm.ts';
import type { Env, MeetingRow, Member, RosterMember, Subteam, TaskRow, Team, Viewer } from '../types.ts';
import { ERRORS, FLASH } from '../ui.ts';
import { all, first, logTask, MEETING_EXPECTED, MEETING_SELECT, meetingTeams, nowIso, run, TASK_SELECT, TASK_VISIBLE, visible, type Param } from './db.ts';
import { castDecisionVote, confirmDecision, createDecision, getDecisionById, listDecisionVotes, listVisibleDecisions, proposeOrApplyOverturn, retireOrVetoDecision } from './decisions.ts';
import { loadMeeting } from './meetings.ts';
import { recordEdit, snapshotOutreach } from './history.ts';
import { activeMemberEmails, addressList, recipientsOk, sendNewMessage, studentAudienceEmails, threadById, threadList, threadMessages } from './inbox.ts';
import {
	listDiscordChannels,
	listDiscordMessages,
	listGithubCommits,
	listGithubFiles,
	listGithubRepos,
	readGithubFile,
	syncGithubOrg,
	triggerDiscordArchiveBackfill
} from './archive.ts';
import {
	addComment,
	createAnnouncement,
	deleteAnnouncement,
	deleteComment,
	getAnnouncement,
	isDiscordWebhookUrl,
	listAnnouncements,
	listComments,
	listGithubItems,
	loadIntegrationsConfig,
	loadIntegrationsStatus,
	maskWebhookUrl,
	mirrorAnnouncementToDiscord,
	normalizeGithubRepos,
	saveIntegrationsConfig,
	syncDiscordRoles,
	syncGithubRepos,
	updateAnnouncement,
	type HubCommentEntity
} from './integrations.ts';
import { canEdit, canRead, createPage, latestVersion, pageBySlug, type Audience, type DocKind } from './knowledge.ts';
import { createOwnerSlide, deleteOwnerSlide, listOwnerSlides, reorderOwnerSlides, updateOwnerSlide, type SlideOwner } from './slides.ts';
import { ALL_LEADS_PATH, ALL_LEADS_SLUG, allLeadsRoster, onAllLeads } from './teams.ts';
import { addOutreach, bulkDeleteOutreach, bulkUpdateOutreach, isBulkField, listOutreach, outreachById, readOutreach } from './outreach.ts';

export const MCP_PROTOCOL_VERSION = '2025-03-26';

type Args = Record<string, unknown>;
type DispatchFields = Record<string, string | number | boolean | (string | number)[] | null | undefined>;
export type McpDispatch = (path: string, fields?: DispatchFields) => Promise<unknown>;
export type McpToolDef = { name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] } };
type ToolEntry = McpToolDef & {
	allow?: (v: Viewer) => boolean;
	run: (env: Env, v: Viewer, args: Args, dispatch: McpDispatch) => Promise<unknown>;
};

const BOARD_PREFIX = 'board-';
const MY_MEETINGS = `${MEETING_SELECT}
	WHERE m.date BETWEEN ?2 AND ?3 AND (
		m.kind = 'event'
		OR EXISTS (SELECT 1 FROM members mb WHERE mb.id = ?1 AND ${MEETING_EXPECTED.replaceAll('?1', 'm.id')})
	)
	ORDER BY m.date, m.time, m.id`;

const taskJson = (t: TaskRow, url: string) => ({
	id: String(t.id), board: false, title: t.title, details: t.details,
	due_date: t.due_date, due_time: t.due_time, status: t.status, completed_at: t.completed_at,
	urgent: !!t.urgent, team: t.team_name, team_id: t.team_id, meeting: t.meeting_title,
	assignee: t.assignee_name, assignee_id: t.assignee_id, assigned_by: t.assigner_name,
	url: `${url}/tasks/${t.id}`
});

const boardJson = (b: Pick<BoardTask, 'id' | 'title' | 'details' | 'due_date' | 'status' | 'team_name'>, url: string) => ({
	id: BOARD_PREFIX + b.id, board: true, title: b.title, details: b.details,
	due_date: b.due_date, due_time: '', status: b.status, completed_at: null,
	urgent: false, team: b.team_name, meeting: null, assigned_by: null,
	url: url + boardTaskHref(b.id)
});

const meetingJson = (m: MeetingRow, url: string) => ({
	id: m.id, kind: m.kind, title: m.title, date: m.date, time: m.time, end_time: m.end_time,
	location: m.location, doc_url: m.doc_url, agenda: m.agenda,
	teams: meetingTeams(m).map((t) => t.name), host: m.host_name ?? null,
	url: `${url}/meetings/${m.id}`
});

const s = (v: unknown, max = 5000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null);
const numList = (v: unknown): number[] =>
	Array.isArray(v) ? [...new Set(v.map(n).filter((id): id is number => !!id && id > 0))] : [];

function strRecord(v: unknown): Record<string, string | number | boolean | (string | number)[]> {
	if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
	const out: Record<string, string | number | boolean | (string | number)[]> = {};
	for (const [k, val] of Object.entries(v as Args)) {
		if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') out[k] = val;
		else if (Array.isArray(val)) out[k] = val.filter((x): x is string | number => typeof x === 'string' || typeof x === 'number');
	}
	return out;
}

const reqId = (a: Args, key = 'id') => {
	const v = n(a[key]);
	if (!v) throw new Error(`${key} is required.`);
	return v;
};
const reqStr = (a: Args, key: string, max = 500) => {
	const v = s(a[key], max);
	if (!v) throw new Error(`${key} is required.`);
	return v;
};
const reqBoardId = (a: Args) => {
	const raw = s(a.id, 100).replace(/^board-/, '');
	if (!raw) throw new Error('id is required.');
	return raw;
};
const reqEnum = (a: Args, key: string, allowed: string[]) => {
	const v = s(a[key], 30);
	if (!allowed.includes(v)) throw new Error(`${key} must be ${allowed.join(', ')}.`);
	return v;
};
const reqIds = (a: Args, key = 'ids') => {
	const ids = numList(a[key]);
	if (!ids.length) throw new Error(`${key} must be a non-empty array of integers.`);
	return ids;
};

async function resolveSlideTarget(
	env: Env,
	v: Viewer,
	args: Args,
	requireWrite: boolean
): Promise<{ owner: SlideOwner; url: string }> {
	const slug = s(args.slug, 120);
	const meetingId = n(args.meeting_id);
	if (slug && meetingId) throw new Error('Specify either slug or meeting_id, not both.');
	if (!slug && !meetingId) throw new Error('Provide slug (Hub slide deck) or meeting_id (meeting deck).');
	if (slug) {
		const page = await pageBySlug(env.DB, slug);
		if (!page || !canRead(v, page)) throw new Error('Slide deck not found.');
		if (requireWrite && !(await canEdit(env.DB, v, page))) throw new Error('You do not have permission to edit this slide deck.');
		return { owner: { kind: 'page', id: page.id }, url: `${env.APP_URL}/handbook/${page.slug}` };
	}
	const m = await loadMeeting(env, v, String(meetingId!));
	if (!m) throw new Error('Meeting not found.');
	if (requireWrite && !canEditMeeting(v, m)) throw new Error('You do not have permission to edit slides on this meeting.');
	return { owner: { kind: 'meeting', id: m.id }, url: `${env.APP_URL}/meet/${m.id}` };
}

function slideMetaFromArgs(a: Args): Record<string, unknown> | undefined {
	const meta: Record<string, unknown> = {};
	if (typeof a.eyebrow === 'string' && a.eyebrow.trim()) meta.eyebrow = a.eyebrow.trim().slice(0, 80);
	if (Array.isArray(a.bullets)) meta.bullets = a.bullets.map((x) => s(x, 300)).filter(Boolean);
	if (Array.isArray(a.x_urls)) meta.xUrls = a.x_urls.map((x) => s(x, 300)).filter(Boolean);
	return Object.keys(meta).length ? meta : undefined;
}

// Schema property helpers
const prop = (type: string, description?: string, extra?: Args) => ({ type, ...(description ? { description } : {}), ...extra });
const S = (d?: string) => prop('string', d);
const I = (d?: string) => prop('integer', d);
const B = (d?: string) => prop('boolean', d);
const O = (d?: string) => prop('object', d);
const E = (values: string[], d?: string) => prop('string', d, { enum: values });
const A = (items: 'string' | 'integer', d?: string) => prop('array', d, { items: { type: items } });

const def = (
	name: string,
	description: string,
	properties: Record<string, unknown>,
	required: string[] | null,
	runFn: ToolEntry['run'],
	allow?: (v: Viewer) => boolean
): ToolEntry => ({
	name, description,
	inputSchema: { type: 'object', properties, ...(required?.length ? { required } : {}) },
	...(allow ? { allow } : {}),
	run: runFn
});

const post = (
	name: string,
	description: string,
	properties: Record<string, unknown>,
	required: string[] | null,
	build: (a: Args) => [string, DispatchFields?],
	allow?: (v: Viewer) => boolean
): ToolEntry => def(name, description, properties, required, async (_e, _v, a, dispatch) => {
	const [path, fields] = build(a);
	return dispatch(path, fields ?? {});
}, allow);

const CONTACT_FIELDS = ['organization', 'name', 'kind', 'region', 'email', 'phone', 'link', 'purpose', 'owner', 'status', 'priority', 'amount', 'outcome', 'notes', 'source'];
const OUTREACH_PROPS = Object.fromEntries(CONTACT_FIELDS.map((k) => [k, S()]));
const BOARD_PROPS = {
	title: S(), details: S(), due_date: S('YYYY-MM-DD'),
	status: E(['open', 'in_progress', 'done']),
	person_ids: A('integer', 'Member IDs responsible'),
	subteam_ids: A('integer', 'Subteam IDs responsible')
};
const boardForm = (a: Args): DispatchFields => ({
	title: s(a.title, 200), details: s(a.details, 5000), due_date: s(a.due_date, 20),
	status: s(a.status, 20) || 'open', person: numList(a.person_ids), subteam: numList(a.subteam_ids)
});
const audienceOf = (a: Args) => (a.audience === 'students' ? 'students' : a.audience === 'members' || a.all_members === true ? 'members' : '');

const TOOLS: ToolEntry[] = [
	// ---------- Profile & Availability ----------
	def('me', 'Get the authenticated Hub member profile, role, teams, weekly availability, and open task count.', {}, null, async (env, v) => {
		const teams = await all<Pick<Team, 'id' | 'name' | 'kind'>>(
			env.DB,
			`SELECT DISTINCT t.id, t.name, t.kind FROM teams t
			 LEFT JOIN team_members tm ON tm.team_id = t.id AND tm.member_id = ?1
			 WHERE t.archived = 0 AND (tm.member_id IS NOT NULL OR (?2 = 1 AND t.kind = 'exec'))
			 ORDER BY CASE WHEN t.kind = 'exec' THEN 0 ELSE 1 END, t.name COLLATE NOCASE`,
			v.id, isExec(v) ? 1 : 0
		);
		const open = await first<{ n: number }>(env.DB, "SELECT COUNT(*) AS n FROM tasks WHERE assignee_id = ? AND status = 'open'", v.id);
		return {
			id: v.id, name: v.name, email: v.email, role: v.role, title: v.title,
			available_hours: v.available_hours ?? null, business: v.business, teams,
			open_tasks: open?.n ?? 0, hub_url: env.APP_URL
		};
	}),

	post('set_availability', 'Set your weekly available hours (0-168, or empty string to clear).',
		{ hours: S('Hours per week (e.g. "6") or "" to clear') }, ['hours'],
		(a) => ['/?/availability', { hours: s(a.hours, 20) }]),

	// ---------- Tasks ----------
	def('list_tasks', 'List Hub tasks visible to you. Defaults to your open tasks (including shared team-board tasks).', {
		scope: E(['mine', 'all'], 'mine (default) or all visible tasks'),
		status: E(['open', 'done', 'dropped', 'all'], 'Filter by task status (default: open)'),
		team_id: I('Optional team ID filter'),
		q: S('Optional text search on title or details'),
		limit: I('Max tasks to return (1-200, default 50)')
	}, null, async (env, v, args) => {
		const scope = args.scope === 'all' ? 'all' : 'mine';
		const status = args.status === 'done' || args.status === 'dropped' || args.status === 'all' ? args.status : 'open';
		const teamId = n(args.team_id);
		const q = s(args.q, 200).toLowerCase();
		const limit = Math.min(200, Math.max(1, n(args.limit) ?? 50));

		const where: string[] = [visible(v, TASK_VISIBLE)];
		const params: Param[] = [v.id];
		if (scope === 'mine') where.push('t.assignee_id = ?1');
		if (status !== 'all') where.push(`t.status = ?${params.push(status)}`);
		if (teamId) where.push(`t.team_id = ?${params.push(teamId)}`);
		if (q) where.push(`lower(t.title || ' ' || t.details) LIKE ?${params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)} ESCAPE '\\'`);
		params.push(limit);
		const rows = await all<TaskRow>(env.DB, `${TASK_SELECT} WHERE ${where.join(' AND ')} ORDER BY t.due_date, t.id LIMIT ?${params.length}`, ...params);
		const tasks: Record<string, unknown>[] = rows.map((t) => taskJson(t, env.APP_URL));

		if (scope === 'mine' && (status === 'open' || status === 'all')) {
			const shared = await all<Pick<BoardTask, 'id' | 'title' | 'details' | 'due_date' | 'status' | 'team_name'>>(
				env.DB,
				`SELECT b.id, b.title, b.details, b.due_date, b.status, t.name AS team_name
				 FROM board_tasks b JOIN teams t ON t.id = b.team_id
				 WHERE EXISTS (SELECT 1 FROM board_task_recipients r WHERE r.task_id = b.id AND r.member_id = ?1)
				   AND (?2 IS NULL OR b.team_id = ?2)
				 ORDER BY b.due_date, b.id`,
				v.id, teamId
			).catch(() => []);
			for (const b of shared) {
				if (status === 'open' && b.status === 'done') continue;
				if (q && !`${b.title} ${b.details}`.toLowerCase().includes(q)) continue;
				tasks.push(boardJson(b, env.APP_URL));
			}
		}
		return { count: tasks.length, tasks };
	}),

	def('get_task', 'Get full details and activity/comment history for a task.', { id: I('Task ID') }, ['id'], async (env, v, args) => {
		const task = await first<TaskRow>(env.DB, `${TASK_SELECT} WHERE t.id = ?`, reqId(args));
		if (!task || !canSeeTask(v, task)) throw new Error('Task not found.');
		const events = await all<{ id: number; kind: string; body: string; actor: string | null; created_at: string }>(
			env.DB,
			'SELECT e.id, e.kind, e.body, m.name AS actor, e.created_at FROM task_events e LEFT JOIN members m ON m.id = e.actor_id WHERE e.task_id = ? ORDER BY e.id',
			task.id
		);
		return { task: taskJson(task, env.APP_URL), events };
	}),

	def('create_task', 'Create a new task on the Hub. Regular members can assign to themselves; execs and team leads can assign to others.', {
		title: S('Task title (required)'), due_date: S('Due date YYYY-MM-DD (required)'),
		due_time: S('Optional due time HH:MM (24-hour club time)'), details: S('Optional task details'),
		team_id: I('Optional team ID'),
		assignee_ids: A('integer', 'Member IDs to assign (defaults to you; exec/lead required for others)'),
		urgent: B('Mark task urgent')
	}, ['title', 'due_date'], async (env, v, args) => {
		const title = reqStr(args, 'title', 200);
		const due_date = s(args.due_date, 20), due_time = s(args.due_time, 10);
		if (!isDate(due_date)) throw new Error('due_date must be YYYY-MM-DD.');
		if (due_time && !isTime(due_time)) throw new Error('due_time must be HH:MM.');
		const requested = numList(args.assignee_ids);
		const assignees = requested.length ? requested : [v.id];
		if (!canAssign(v) && assignees.some((id) => id !== v.id)) throw new Error('Only execs and team leads can assign tasks to other people.');
		const ids: number[] = [];
		for (const assigneeId of assignees) {
			const res = await env.DB.prepare(
				`INSERT INTO tasks (title, details, assignee_id, assigned_by, team_id, due_date, due_time, urgent, reminders)
				 SELECT ?, ?, id, ?, ?, ?, ?, ?, ? FROM members WHERE id = ? AND active = 1`
			).bind(title, s(args.details, 5000), v.id, n(args.team_id), due_date, due_time, args.urgent ? 1 : 0, DEFAULT_TASK_REMINDERS_STR, assigneeId).run();
			if (!res.meta.changes) continue;
			const id = Number(res.meta.last_row_id);
			ids.push(id);
			await logTask(env.DB, id, v.id, 'created', 'Created via MCP').run();
		}
		if (!ids.length) throw new Error('Could not create task (check assignee_ids).');
		if (ids.length > 1) {
			await env.DB.prepare('UPDATE tasks SET group_id = ? WHERE id IN (SELECT value FROM json_each(?))').bind(ids[0], JSON.stringify(ids)).run();
		}
		return { created: ids.length, ids, urls: ids.map((id) => `${env.APP_URL}/tasks/${id}`) };
	}),

	post('edit_task', 'Edit an existing task (title, details, due date/time, team, assignees, urgency, reminders).',
		{ id: I('Task ID'), title: S(), details: S(), due_date: S('YYYY-MM-DD'), due_time: S('Optional HH:MM'), team_id: I(), assignee_ids: A('integer'), urgent: B() },
		['id', 'title', 'due_date', 'assignee_ids'],
		(a) => [`/tasks/${reqId(a)}?/save`, {
			title: s(a.title, 200), details: s(a.details, 10_000), due_date: s(a.due_date, 20),
			due_time: s(a.due_time, 10), team: n(a.team_id) ?? '', assignee: numList(a.assignee_ids), urgent: a.urgent ? '1' : '0'
		}]),

	def('update_task_status', 'Update the status of a task (open, done, dropped) or a team-board task (id starting with "board-", status open, in_progress, or done).',
		{ id: S('Task ID (e.g. "42" or "board-abc123")'), status: E(['open', 'in_progress', 'done', 'dropped']) },
		['id', 'status'], async (env, v, args) => {
			const rawId = reqStr(args, 'id', 100), status = s(args.status, 20);
			if (rawId.startsWith(BOARD_PREFIX)) {
				if (!['open', 'in_progress', 'done'].includes(status)) throw new Error('Board tasks support status: open, in_progress, or done.');
				const bt = await first<{ id: string; team_id: number }>(env.DB, 'SELECT id, team_id FROM board_tasks WHERE id = ?', rawId.slice(BOARD_PREFIX.length));
				if (!bt) throw new Error('Board task not found.');
				const onBoard = await first(env.DB, 'SELECT 1 FROM board_task_recipients WHERE task_id = ? AND member_id = ?', bt.id, v.id);
				if (!isExec(v) && !v.leadOf.has(bt.team_id) && !onBoard) throw new Error('You do not have permission to update this board task.');
				await run(env.DB, 'UPDATE board_tasks SET status = ?, updated_at = ? WHERE id = ?', status, nowIso(), bt.id);
				return { id: rawId, status, ok: true };
			}
			const taskId = n(rawId);
			if (!taskId) throw new Error('Invalid task id.');
			if (!['open', 'done', 'dropped'].includes(status)) throw new Error('Tasks support status: open, done, or dropped.');
			const task = await first<TaskRow>(env.DB, `${TASK_SELECT} WHERE t.id = ?`, taskId);
			if (!task) throw new Error('Task not found.');
			const allowed = status === 'dropped' ? canCompleteTask(v, task) || task.assigned_by === v.id : canCompleteTask(v, task);
			if (!allowed) throw new Error('You do not have permission to update this task.');
			const now = nowIso();
			await env.DB.batch([
				env.DB.prepare('UPDATE tasks SET status = ?, completed_at = ?, updated_at = ? WHERE id = ?').bind(status, status === 'done' ? now : null, now, task.id),
				logTask(env.DB, task.id, v.id, status === 'done' ? 'done' : status === 'dropped' ? 'dropped' : 'reopened', `Marked ${status} via MCP`)
			]);
			return { id: String(task.id), status, ok: true, url: `${env.APP_URL}/tasks/${task.id}` };
		}),

	def('add_task_comment', 'Add a comment to a task you can view.', { id: I('Task ID'), comment: S('Comment text') }, ['id', 'comment'], async (env, v, args) => {
		const taskId = reqId(args), comment = reqStr(args, 'comment', 5000);
		const task = await first<TaskRow>(env.DB, `${TASK_SELECT} WHERE t.id = ?`, taskId);
		if (!task || !canSeeTask(v, task)) throw new Error('Task not found.');
		await logTask(env.DB, task.id, v.id, 'comment', comment).run();
		return { ok: true, id: task.id, url: `${env.APP_URL}/tasks/${task.id}` };
	}),

	post('remind_task', 'Email a manual reminder with your message to everyone who has not finished a task.',
		{ id: I('Task ID'), message: S('Reminder message') }, ['id', 'message'],
		(a) => [`/tasks/${reqId(a)}?/remind`, { message: s(a.message, 2000) }]),

	post('remove_task_assignee', 'Remove an assignee copy from a shared task.',
		{ id: I('Task copy ID to remove') }, ['id'],
		(a) => [`/tasks/${reqId(a)}?/remove`]),

	// ---------- Team Board Tasks ----------
	post('create_board_task', 'Create a shared task card on a team Kanban board.',
		{ team_id: I('Team ID'), ...BOARD_PROPS }, ['team_id', 'title', 'due_date'],
		(a) => [`/teams/${reqId(a, 'team_id')}/board`, boardForm(a)]),

	post('edit_board_task', 'Edit a team board task card.',
		{ id: S('Board task ID (with or without board- prefix)'), ...BOARD_PROPS }, ['id', 'title', 'due_date'],
		(a) => [`/board-tasks/${reqBoardId(a)}?/edit`, boardForm(a)]),

	post('claim_board_task', 'Claim or unclaim a team board task card.',
		{ id: S('Board task ID (with or without board- prefix)') }, ['id'],
		(a) => [`/board-tasks/${reqBoardId(a)}?/claim`]),

	post('comment_board_task', 'Add a comment to a team board task card.',
		{ id: S('Board task ID (with or without board- prefix)'), body: S('Comment text') }, ['id', 'body'],
		(a) => [`/board-tasks/${reqBoardId(a)}?/comment`, { body: s(a.body, 5000) }]),

	// ---------- Meetings ----------
	def('list_meetings', 'List meetings and club events you are on (upcoming by default).', {
		days_back: I('Days in the past to include (default 0, max 90)'),
		days_ahead: I('Days ahead to include (default 30, max 180)')
	}, null, async (env, v, args) => {
		const today = todayIn(env.TIMEZONE);
		const back = Math.min(90, Math.max(0, n(args.days_back) ?? 0));
		const ahead = Math.min(180, Math.max(1, n(args.days_ahead) ?? 30));
		const rows = await all<MeetingRow>(env.DB, MY_MEETINGS, v.id, addDays(today, -back), addDays(today, ahead));
		return { count: rows.length, meetings: rows.map((m) => meetingJson(m, env.APP_URL)) };
	}),

	def('get_meeting', 'Get details for a meeting: metadata, agenda items, checklist, decisions (open questions and what was decided), the agenda with its checklist and decisions as one text (agenda_document), attendance, summaries, updates, and action items.',
		{ id: I('Meeting ID') }, ['id'], async (env, v, args) => {
			const mid = reqId(args);
			const m = await loadMeeting(env, v, String(mid));
			if (!m) throw new Error('Meeting not found.');
			const [agendaItems, attendance, actions, updates, checklist, decisions] = await Promise.all([
				all(env.DB, 'SELECT * FROM meeting_agenda_items WHERE meeting_id = ? ORDER BY sort, id', mid).catch(() => []),
				all(env.DB, 'SELECT a.member_id, m.name, a.status, a.self_report FROM attendance a JOIN members m ON m.id = a.member_id WHERE a.meeting_id = ? ORDER BY m.name COLLATE NOCASE', mid).catch(() => []),
				all<TaskRow>(env.DB, `${TASK_SELECT} WHERE t.meeting_id = ? ORDER BY t.id`, mid).catch(() => []),
				all(env.DB, 'SELECT u.member_id, m.name, u.body, u.updated_at FROM meeting_updates u JOIN members m ON m.id = u.member_id WHERE u.meeting_id = ? ORDER BY u.updated_at DESC', mid).catch(() => []),
				all<{ id: number; title: string; done: number }>(env.DB, 'SELECT id, title, done FROM meeting_checklist WHERE meeting_id = ? ORDER BY sort, id', mid).catch(() => []),
				all<{ id: number; question: string; summary: string; kb_slug: string; kb_title: string }>(
					env.DB, "SELECT id, question, summary, kb_slug, kb_title FROM meeting_decisions WHERE meeting_id = ? ORDER BY summary != '', id", mid
				).catch(() => [])
			]);
			const callPresence = env.MEETING_ROOMS
				? await env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${mid}`))
					.fetch(`https://meeting-room/meeting-${mid}/presence`)
					.then((r) => (r.ok ? (r.json() as Promise<{ count: number; peers: Array<{ memberId: number; name: string }> }>) : { count: 0, peers: [] }))
					.catch(() => ({ count: 0, peers: [] }))
				: { count: 0, peers: [] };
			return {
				meeting: meetingJson(m, env.APP_URL),
				call: {
					join_url: `${env.APP_URL}/meet/${mid}`,
					active_count: callPresence.count,
					participants: callPresence.peers.map((p) => ({ member_id: p.memberId, name: p.name }))
				},
				agenda_document: agendaDocument(m.agenda, checklist.map((c) => ({ title: c.title, done: !!c.done })), decisions),
				notes: m.notes,
				agenda_items: agendaItems,
				checklist: checklist.map((c) => ({ id: c.id, title: c.title, done: !!c.done })),
				decisions: decisions.map((d) => ({ ...d, decided: !!d.summary })),
				attendance, updates,
				actions: actions.map((t) => taskJson(t, env.APP_URL))
			};
		}),

	post('create_meeting', 'Schedule a new team meeting or club event (execs and team leads).', {
		title: S(), date: S('YYYY-MM-DD'), time: S('Optional HH:MM'), end_time: S('Optional HH:MM'),
		location: S(), doc_url: S(), agenda: S(), kind: E(['meeting', 'event']),
		team_ids: A('integer', 'Team IDs (required for team meetings)'), all_leads: B(),
		repeat: I('Repeat interval in days (0, 7, or 14)'), until: S('Repeat end date YYYY-MM-DD'),
		notify: B('Email everyone immediately on creation')
	}, ['title', 'date'], (a) => ['/meetings', {
		title: s(a.title, 200), date: s(a.date, 20), time: s(a.time, 10), end_time: s(a.end_time, 10),
		location: s(a.location, 300), doc_url: s(a.doc_url, 500), agenda: s(a.agenda, 5000),
		kind: a.kind === 'event' ? 'event' : 'meeting', team: numList(a.team_ids),
		all_leads: a.all_leads ? '1' : '0', repeat: n(a.repeat) ?? 0, until: s(a.until, 20), notify: a.notify ? '1' : '0'
	}]),

	post('edit_meeting', 'Edit a meeting (title, date, time, location, agenda, notes, etc.).',
		{ id: I('Meeting ID'), fields: O('Form fields to submit (title, date, time, end_time, location, agenda, notes, reason, etc.)') },
		['id', 'fields'], (a) => [`/meetings/${reqId(a)}?/save`, strRecord(a.fields)]),

	post('delete_meeting', 'Cancel/delete a meeting (provide reason for upcoming meetings so attendees are notified).',
		{ id: I('Meeting ID'), reason: S('Reason for canceling (required for upcoming meetings)'), series: B('Also cancel later meetings in the series') },
		['id'], (a) => [`/meetings/${reqId(a)}?/delete`, { reason: s(a.reason, 500), ...(a.series ? { series: '1' } : {}) }]),

	post('announce_meeting', 'Email everyone on an upcoming meeting now.',
		{ id: I('Meeting ID') }, ['id'], (a) => [`/meetings/${reqId(a)}?/announce`]),

	post('set_meeting_attendance', 'Record attendance for a meeting. Pass statuses as { "<member_id>": "present"|"late"|"excused"|"absent" }.',
		{ id: I('Meeting ID'), statuses: O('Map of member ID to present, late, excused, or absent') }, ['id', 'statuses'],
		(a) => {
			const fields: Record<string, string> = {};
			for (const [k, val] of Object.entries(strRecord(a.statuses))) fields[k.startsWith('att_') ? k : `att_${k}`] = String(val);
			return [`/meetings/${reqId(a)}?/attendance`, fields];
		}),

	post('check_in_meeting', 'Self check-in to a meeting you are on.',
		{ id: I('Meeting ID'), status: E(['present', 'late'], 'present = Here (the default), late = Partial') }, ['id'],
		(a) => [`/meetings/${reqId(a)}?/checkIn`, { status: a.status === 'late' ? 'late' : 'present' }]),

	post('add_meeting_agenda', "Add one line to a meeting's agenda, leaving the rest of it as it is. Use save_meeting_agenda to rewrite the whole agenda.",
		{ id: I('Meeting ID'), title: S('Agenda item title'), duration: I('Optional duration in minutes') }, ['id', 'title'],
		(a) => [`/meetings/${reqId(a)}/agenda`, { title: s(a.title, 200), ...(n(a.duration) ? { duration: n(a.duration)! } : {}) }]),

	post('save_meeting_agenda', 'Save a meeting\'s agenda as Markdown text. Can also carry "## Checklist" and "## Decisions" sections. get_meeting returns this text as agenda_document.',
		{ id: I('Meeting ID'), body: S('Markdown agenda text, optionally with ## Checklist and ## Decisions sections') }, ['id', 'body'],
		(a) => {
			const mid = reqId(a);
			if (typeof a.body !== 'string') throw new Error('body is required.');
			return [`/meetings/${mid}/agenda`, { agenda: s(a.body, 80_000) }];
		}),

	post('save_meeting_update', 'Submit or update your written pre-meeting progress update.',
		{ id: I('Meeting ID'), body: S('Your written update') }, ['id', 'body'],
		(a) => [`/meetings/${reqId(a)}/update`, { body: s(a.body, 5000) }]),

	post('save_meeting_summary', 'Save a meeting notes / summary Markdown document.',
		{ id: I('Meeting ID'), body: S('Markdown notes text') }, ['id', 'body'],
		(a) => [`/meetings/${reqId(a)}/agenda`, { summary: s(a.body, 50_000) }]),

	def('manage_meeting_checklist', "Add, edit, toggle, or delete an item on a meeting's checklist. get_meeting lists them with their IDs.",
		{ id: I('Meeting ID'), op: E(['add', 'edit', 'toggle', 'delete'], 'Operation (default: add)'), title: S('Checklist item text'), item_id: I('Checklist item ID') },
		['id'], async (env, v, args) => {
			const mid = reqId(args), op = s(args.op, 20) || 'add', itemId = n(args.item_id), title = s(args.title, 300);
			const m = await loadMeeting(env, v, String(mid));
			if (!m || !canEditMeeting(v, m)) throw new Error('Forbidden.');
			if (op === 'toggle' && itemId) await run(env.DB, 'UPDATE meeting_checklist SET done = 1 - done WHERE id = ? AND meeting_id = ?', itemId, mid);
			else if (op === 'edit' && itemId && title) await run(env.DB, 'UPDATE meeting_checklist SET title = ? WHERE id = ? AND meeting_id = ?', title, itemId, mid);
			else if (op === 'delete' && itemId) await run(env.DB, 'DELETE FROM meeting_checklist WHERE id = ? AND meeting_id = ?', itemId, mid);
			else if (title) await run(env.DB, 'INSERT INTO meeting_checklist (meeting_id, title, done, sort, created_by, created_at) VALUES (?, ?, 0, 999, ?, ?)', mid, title, v.id, nowIso());
			return { ok: true };
		}),

	def('add_meeting_decision', 'Add a decision to a meeting. Give `question` alone for an open question, `summary` alone to record a decision, or both.',
		{ id: I('Meeting ID'), question: S('What is to be decided'), summary: S('What was decided'), kb_slug: S('Optional KB slug'), append_kb: B('Append to KB page (default: true)') },
		['id'], async (env, v, args) => {
			const mid = reqId(args), question = s(args.question, 2000), summary = s(args.summary, 2000);
			const m = await loadMeeting(env, v, String(mid));
			if (!m || !canEditMeeting(v, m)) throw new Error('Forbidden.');
			if (!question && !summary) throw new Error('Give a question, a summary, or both.');
			await run(
				env.DB,
				"INSERT INTO meeting_decisions (meeting_id, question, summary, kb_slug, kb_title, decided_by, created_at) VALUES (?, ?, ?, ?, '', ?, ?)",
				mid, question, summary, s(args.kb_slug, 120), summary ? v.id : null, nowIso()
			);
			return { ok: true };
		}),

	def('edit_meeting_decision', "Change or delete one of a meeting's decisions (get_meeting lists them with their IDs).", {
		id: I('Meeting ID'), decision_id: I('Decision ID'), op: E(['edit', 'delete'], 'Operation (default: edit)'),
		question: S('What is to be decided'), summary: S('What was decided'),
		kb_slug: S('Knowledge Base page slug'), append_kb: B('Append to KB page (default: true)')
	}, ['id', 'decision_id'], async (env, v, args) => {
		const mid = reqId(args), decisionId = reqId(args, 'decision_id');
		const m = await loadMeeting(env, v, String(mid));
		if (!m || !canEditMeeting(v, m)) throw new Error('Forbidden.');
		if (s(args.op, 20) === 'delete') {
			await run(env.DB, 'DELETE FROM meeting_decisions WHERE id = ? AND meeting_id = ?', decisionId, mid);
			return { ok: true };
		}
		const q = typeof args.question === 'string' ? s(args.question, 2000) : null;
		const sm = typeof args.summary === 'string' ? s(args.summary, 2000) : null;
		const kb = typeof args.kb_slug === 'string' ? s(args.kb_slug, 120) : null;
		await run(
			env.DB,
			"UPDATE meeting_decisions SET question = COALESCE(?, question), summary = COALESCE(?, summary), kb_slug = COALESCE(?, kb_slug), decided_by = CASE WHEN ? IS NOT NULL AND ? != '' THEN ? ELSE decided_by END WHERE id = ? AND meeting_id = ?",
			q, sm, kb, sm, sm, v.id, decisionId, mid
		);
		return { ok: true };
	}),

	post('add_meeting_actions', 'Create action item tasks from a meeting.',
		{ id: I('Meeting ID'), titles: A('string'), assignees: A('integer'), due_dates: A('string', 'YYYY-MM-DD per item') },
		['id', 'titles', 'assignees', 'due_dates'],
		(a) => [`/meetings/${reqId(a)}/actions`, {
			title: Array.isArray(a.titles) ? a.titles.map((x) => s(x, 200)) : [],
			assignee: numList(a.assignees),
			due_date: Array.isArray(a.due_dates) ? a.due_dates.map((x) => s(x, 20)) : []
		}]),

	// ---------- Teams & Subteams ----------
	def('list_teams', 'List active club teams visible to you.', {}, null, async (env, v) => {
		const rows = await all<{ id: number; name: string; kind: 'exec' | 'project'; description: string; members: number }>(
			env.DB,
			`SELECT t.id, t.name, t.kind, t.description,
				(SELECT COUNT(*) FROM team_members tm JOIN members m ON m.id = tm.member_id WHERE tm.team_id = t.id AND m.active = 1) AS members
			 FROM teams t WHERE t.archived = 0 AND (t.kind != 'exec' OR ?1 = 1)
			 ORDER BY CASE WHEN t.kind = 'exec' THEN 0 ELSE 1 END, t.name COLLATE NOCASE`,
			isExec(v) ? 1 : 0
		);
		return { count: rows.length, teams: rows.map((t) => ({ ...t, is_member: v.teamIds.has(t.id) || (t.kind === 'exec' && isExec(v)), url: `${env.APP_URL}/teams/${t.id}` })) };
	}),

	def('get_team', 'Get details for a team: members, subteams, and open board tasks.', { team_id: I('Team ID') }, ['team_id'], async (env, v, args) => {
		const team = await first<Team>(env.DB, 'SELECT * FROM teams WHERE id = ?', reqId(args, 'team_id'));
		if (!team || (team.kind === 'exec' && !isExec(v))) throw new Error('Team not found.');
		const [roster, subteams, subRoster, board] = await Promise.all([
			all<RosterMember>(
				env.DB,
				`SELECT m.id, m.name, m.email, m.role, m.available_hours, COALESCE(m.title, '') AS club_title, tm.is_lead, tm.title, tm.can_manage_page
				 FROM team_members tm JOIN members m ON m.id = tm.member_id
				 WHERE tm.team_id = ? AND m.active = 1
				 ORDER BY m.role = 'exec' DESC, tm.is_lead DESC, tm.title = '', m.name COLLATE NOCASE`,
				team.id
			),
			all<Subteam>(env.DB, 'SELECT * FROM subteams WHERE team_id = ? ORDER BY archived, name COLLATE NOCASE', team.id).catch(() => []),
			all<{ subteam_id: number; member_id: number }>(env.DB, 'SELECT subteam_id, member_id FROM subteam_members WHERE team_id = ?', team.id).catch(() => []),
			all<Pick<BoardTask, 'id' | 'title' | 'details' | 'due_date' | 'status' | 'team_name'>>(
				env.DB,
				"SELECT b.id, b.title, b.details, b.due_date, b.status, t.name AS team_name FROM board_tasks b JOIN teams t ON t.id = b.team_id WHERE b.team_id = ? AND b.status != 'done' ORDER BY b.due_date, b.id",
				team.id
			).catch(() => [])
		]);
		return {
			id: team.id, name: team.name, kind: team.kind, description: team.description, url: `${env.APP_URL}/teams/${team.id}`,
			members: roster.map((m) => ({
				id: m.id, name: m.name, ...(isExec(v) ? { email: m.email } : {}),
				role: m.role, is_lead: !!m.is_lead, title: team.kind === 'exec' ? (m.club_title || m.title) : m.title, can_edit_page: m.role === 'exec' || !!m.can_manage_page
			})),
			subteams: subteams.filter((st) => !st.archived).map((st) => {
				const assigned = roster.filter((m) => subRoster.some((r) => r.subteam_id === st.id && r.member_id === m.id));
				return {
					id: st.id,
					name: st.name,
					description: st.description,
					leads: assigned.filter((m) => !!m.is_lead).map((m) => ({ id: m.id, name: m.name, title: m.title })),
					members: assigned.map((m) => ({ id: m.id, name: m.name, is_lead: !!m.is_lead, title: m.title }))
				};
			}),
			board_tasks: board.map((b) => boardJson(b, env.APP_URL))
		};
	}),

	def('get_all_leads', 'The All Leads page, for leads and execs: roster, upcoming meetings, and document.', {}, null, async (env, v) => {
		if (!(await onAllLeads(env.DB, v))) throw new Error('Only leads and execs can open the All Leads page.');
		const [roster, meetings] = await Promise.all([
			allLeadsRoster(env.DB),
			all<{ id: number; title: string; date: string; time: string; location: string }>(
				env.DB, 'SELECT id, title, date, time, location FROM meetings WHERE all_leads = 1 AND date >= ? ORDER BY date, time LIMIT 10', todayIn(env.TIMEZONE)
			)
		]);
		return {
			name: 'All Leads', url: `${env.APP_URL}${ALL_LEADS_PATH}`,
			document: { slug: ALL_LEADS_SLUG, url: `${env.APP_URL}/handbook/${ALL_LEADS_SLUG}` },
			members: roster.map((m) => ({ id: m.id, name: m.name, role: m.role, leads: m.leads ? m.leads.split(', ') : [], weekly_hours: m.available_hours })),
			upcoming_meetings: meetings.map((m) => ({ ...m, url: `${env.APP_URL}/meetings/${m.id}` }))
		};
	}),

	post('add_team_member', 'Add an existing roster member (by member_id) or new person (by name + email) to a team.',
		{ team_id: I(), member_id: I('Existing member ID'), name: S('New person full name'), email: S('New person email'), lead: B('Make them a team lead (execs only)') },
		['team_id'], (a) => [`/teams/${reqId(a, 'team_id')}?/addMember`, { member: n(a.member_id) ?? '', name: s(a.name, 100), email: s(a.email, 200), lead: a.lead ? '1' : '0' }]),

	post('update_team_member', 'Update a member’s title on a team, whether they lead it, or whether they can edit the team’s page. Only given fields change.',
		{ team_id: I(), member_id: I(), lead: B(), title: S(), can_edit_page: B('Let this person edit the team’s page and document.') },
		['team_id', 'member_id'], (a) => [`/teams/${reqId(a, 'team_id')}?/editMember`, {
			member: reqId(a, 'member_id'),
			...(typeof a.lead === 'boolean' ? { lead: a.lead ? '1' : '0' } : {}),
			...(typeof a.title === 'string' ? { title: s(a.title, 80) } : {}),
			...(typeof a.can_edit_page === 'boolean' ? { page: a.can_edit_page ? '1' : '0' } : {})
		}]),

	post('remove_team_member', 'Remove a member from a team.',
		{ team_id: I(), member_id: I() }, ['team_id', 'member_id'],
		(a) => [`/teams/${reqId(a, 'team_id')}?/removeMember`, { member: reqId(a, 'member_id') }]),

	post('create_subteam', 'Create a subteam under a team.',
		{ team_id: I(), name: S(), description: S() }, ['team_id', 'name'],
		(a) => [`/teams/${reqId(a, 'team_id')}?/addSubteam`, { name: s(a.name, 100), description: s(a.description, 500) }]),

	post('update_team_profile', 'Update a team’s description and resource links (Discord, Drive, GitHub, Cal.com).',
		{ team_id: I(), description: S(), discord_url: S(), drive_url: S(), github_url: S(), cal_url: S() }, ['team_id'],
		(a) => [`/teams/${reqId(a, 'team_id')}?/profile`, {
			description: s(a.description, 500), discord_url: s(a.discord_url, 500),
			drive_url: s(a.drive_url, 500), github_url: s(a.github_url, 500), cal_url: s(a.cal_url, 500)
		}]),

	// ---------- People ----------
	def('list_people', 'List active club members on the roster.', { q: S('Optional name/email/major search') }, null, async (env, v, args) => {
		const q = s(args.q, 100).toLowerCase(), exec = isExec(v);
		const rows = await all<Pick<Member, 'id' | 'name' | 'email' | 'role' | 'title' | 'major' | 'discord' | 'github' | 'linkedin'>>(
			env.DB, 'SELECT id, name, email, role, title, major, discord, github, linkedin FROM members WHERE active = 1 ORDER BY name COLLATE NOCASE'
		).catch(() =>
			all<Pick<Member, 'id' | 'name' | 'email' | 'role' | 'title' | 'major' | 'discord' | 'github'> & { linkedin?: string }>(
				env.DB, 'SELECT id, name, email, role, title, major, discord, github FROM members WHERE active = 1 ORDER BY name COLLATE NOCASE'
			)
		);
		const filtered = q ? rows.filter((m) => `${m.name} ${exec ? m.email : ''} ${m.title} ${m.major ?? ''}`.toLowerCase().includes(q)) : rows;
		return {
			count: filtered.length,
			people: filtered.map((m) => ({
				id: m.id, name: m.name, ...(exec ? { email: m.email } : {}), role: m.role, title: m.title,
				major: m.major ?? '', discord: m.discord, github: m.github ?? '', linkedin: m.linkedin ?? '', url: `${env.APP_URL}/people/${m.id}`
			}))
		};
	}),

	post('add_person', 'Add a person to the club roster (execs only).',
		{ name: S(), email: S(), role: E(['member', 'exec']), team_id: I() }, ['name', 'email'],
		(a) => ['/people?/add', { name: s(a.name, 100), email: s(a.email, 200), role: a.role === 'exec' ? 'exec' : 'member', ...(n(a.team_id) ? { team: n(a.team_id)! } : {}) }],
		isExec),

	post('import_people', 'Bulk import roster members, one per line: "Name, email" or "Name, email, exec" (execs only).',
		{ lines: S() }, ['lines'], (a) => ['/people?/import', { lines: s(a.lines, 50_000) }], isExec),

	post('update_person', 'Update a member profile (your own, or anyone’s if exec).',
		{ id: I('Member ID'), name: S(), email: S(), title: S(), major: S(), discord: S(), github: S(), linkedin: S('LinkedIn URL'), role: E(['member', 'exec']), active: B() },
		['id', 'name', 'email'], (a) => [`/people/${reqId(a)}`, {
			name: s(a.name, 100), email: s(a.email, 200),
			...(a.title !== undefined ? { title: s(a.title, 60) } : {}),
			...(a.major !== undefined ? { major: s(a.major, 120) } : {}),
			...(a.discord !== undefined ? { discord: s(a.discord, 100) } : {}),
			...(a.github !== undefined ? { github: s(a.github, 100) } : {}),
			...(a.linkedin !== undefined ? { linkedin: s(a.linkedin, 300) } : {}),
			...(a.role ? { role: s(a.role, 20) } : {}),
			active: a.active === false ? '' : '1'
		}]),

	// ---------- Knowledge Base, Documents & Slides ----------
	def('list_knowledge', 'List Knowledge Base documents and slide decks you can read.', {}, null, async (env, v) => {
		const rows = await all<{
			id: number; slug: string; title: string; area: string; audience: Audience;
			doc_kind?: DocKind; owner_team_id?: number | null; slide_count?: number; updated_at: string | null;
		}>(
			env.DB,
			`SELECT p.id, p.slug, p.title, p.area, p.audience,
			        COALESCE(p.doc_kind, 'doc') AS doc_kind, p.owner_team_id,
			        (SELECT count(*) FROM meeting_slides WHERE kb_page_id = p.id) AS slide_count,
			        (SELECT max(v.edited_at) FROM kb_versions v WHERE v.page_id = p.id) AS updated_at
			 FROM kb_pages p LEFT JOIN teams t ON t.id = p.team_id
			 WHERE p.removed_at = '' AND (p.team_id IS NULL OR t.archived = 0) ORDER BY p.sort, p.id`
		).catch(() =>
			all<{ id: number; slug: string; title: string; area: string; audience: Audience; updated_at: string | null }>(
				env.DB,
				`SELECT p.id, p.slug, p.title, p.area, p.audience,
				        (SELECT max(v.edited_at) FROM kb_versions v WHERE v.page_id = p.id) AS updated_at
				 FROM kb_pages p LEFT JOIN teams t ON t.id = p.team_id
				 WHERE p.removed_at = '' AND (p.team_id IS NULL OR t.archived = 0) ORDER BY p.sort, p.id`
			)
		);
		const readable = rows.filter((p) => canRead(v, p));
		return {
			count: readable.length,
			pages: readable.map((p) => ({
				slug: p.slug, title: p.title, section: p.area, audience: p.audience,
				doc_kind: (p as { doc_kind?: DocKind }).doc_kind ?? 'doc',
				owner_team_id: (p as { owner_team_id?: number | null }).owner_team_id ?? null,
				...((p as { doc_kind?: DocKind }).doc_kind === 'slides' ? { slide_count: (p as { slide_count?: number }).slide_count ?? 0 } : {}),
				updated_at: p.updated_at, url: `${env.APP_URL}/handbook/${p.slug}`
			}))
		};
	}),

	def('get_knowledge', 'Read a Knowledge Base document or slide deck by slug (includes version_id for documents, or slides array for slide decks).',
		{ slug: S('Page slug (from list_knowledge)') }, ['slug'], async (env, v, args) => {
			const page = await pageBySlug(env.DB, reqStr(args, 'slug', 120));
			if (!page || !canRead(v, page)) throw new Error('Knowledge page not found.');
			if (page.team_id && !(await first(env.DB, "SELECT 1 FROM teams WHERE id = ? AND archived = 0 AND (kind != 'exec' OR ?)", page.team_id, isExec(v) ? 1 : 0))) {
				throw new Error('Knowledge page not found.');
			}
			const docKind: DocKind = page.doc_kind ?? 'doc';
			const latest = await latestVersion(env.DB, page.id);
			const slides = docKind === 'slides' ? await listOwnerSlides(env.DB, { kind: 'page', id: page.id }) : undefined;
			return {
				slug: page.slug, title: page.title, section: page.area, audience: page.audience,
				doc_kind: docKind, owner_team_id: page.owner_team_id ?? null,
				version_id: latest?.id ?? 0, url: `${env.APP_URL}/handbook/${page.slug}`,
				body: latest?.body ?? '',
				...(slides ? { slides } : {})
			};
		}),

	def('create_knowledge_page', 'Create a new Hub document or slide deck (optionally owned by a team).', {
		title: S('Document or slide deck title'),
		doc_kind: E(['doc', 'slides'], 'Format: doc (default) or slides'),
		area: S('Section name'),
		team_id: I('Optional owning team ID'),
		audience: E(['members', 'execs'], 'Access level (execs only for execs)')
	}, ['title'], async (env, v, args) => {
		const title = reqStr(args, 'title', 120);
		const docKind: DocKind = args.doc_kind === 'slides' ? 'slides' : 'doc';
		let audience: Audience = isExec(v) && args.audience === 'execs' ? 'execs' : 'members';
		let ownerTeamId: number | null = n(args.team_id) ?? null;
		let area = s(args.area, 60);
		if (ownerTeamId) {
			const team = await first<{ id: number; name: string; kind: string }>(env.DB, 'SELECT id, name, kind FROM teams WHERE id = ? AND archived = 0', ownerTeamId);
			if (!team || (team.kind === 'exec' && !isExec(v))) ownerTeamId = null;
			else {
				if (team.kind === 'exec') audience = 'execs';
				if (!area) area = team.name;
			}
		}
		const slug = await createPage(env.DB, v, {
			title, area: area || 'Project & teams', audience, owner_team_id: ownerTeamId, doc_kind: docKind
		});
		if (docKind === 'slides') {
			const created = await pageBySlug(env.DB, slug);
			if (created) await createOwnerSlide(env.DB, { kind: 'page', id: created.id }, v.id, { kind: 'title', title, subtitle: '' }).catch(() => {});
		}
		return { ok: true, slug, title, doc_kind: docKind, owner_team_id: ownerTeamId, url: `${env.APP_URL}/handbook/${slug}` };
	}),

	def('list_slides', 'List slides in a Hub slide deck (by slug) or live meeting deck (by meeting_id).',
		{ slug: S('Hub slide deck slug'), meeting_id: I('Meeting ID') }, null, async (env, v, args) => {
			const { owner, url } = await resolveSlideTarget(env, v, args, false);
			const slides = await listOwnerSlides(env.DB, owner);
			return { count: slides.length, url, slides };
		}),

	def('create_slide', 'Add a slide to a Hub slide deck (by slug) or live meeting deck (by meeting_id).', {
		slug: S('Hub slide deck slug'), meeting_id: I('Meeting ID'),
		kind: E(['title', 'article', 'image', 'video', 'embed'], 'Slide kind (default: title)'),
		title: S('Slide title'), subtitle: S('Optional subtitle'),
		body_html: S('Optional HTML body (sanitized)'),
		source_url: S('Optional source/article/embed/media URL'),
		source_label: S('Optional source display label'),
		eyebrow: S('Optional eyebrow label (title slides)'),
		bullets: A('string', 'Optional bullet points (title slides)'),
		x_urls: A('string', 'Optional X/Twitter post URLs (image slides)')
	}, ['title'], async (env, v, args) => {
		const { owner, url } = await resolveSlideTarget(env, v, args, true);
		const slide = await createOwnerSlide(env.DB, owner, v.id, {
			kind: s(args.kind, 20) || 'title',
			title: reqStr(args, 'title', 240),
			subtitle: s(args.subtitle, 600),
			body_html: s(args.body_html, 180_000),
			source_url: s(args.source_url, 1000),
			source_label: s(args.source_label, 120),
			meta: slideMetaFromArgs(args)
		});
		const slides = await listOwnerSlides(env.DB, owner);
		return { ok: true, url, slide, count: slides.length };
	}),

	def('update_slide', 'Update an existing slide in a Hub slide deck (by slug) or live meeting deck (by meeting_id).', {
		slug: S('Hub slide deck slug'), meeting_id: I('Meeting ID'),
		id: S('Slide ID'),
		kind: E(['title', 'article', 'image', 'video', 'embed']),
		title: S(), subtitle: S(), body_html: S(), source_url: S(), source_label: S(),
		eyebrow: S(), bullets: A('string'), x_urls: A('string')
	}, ['id'], async (env, v, args) => {
		const { owner, url } = await resolveSlideTarget(env, v, args, true);
		const slideId = reqStr(args, 'id', 80);
		const meta = slideMetaFromArgs(args);
		const slide = await updateOwnerSlide(env.DB, owner, slideId, {
			...(typeof args.kind === 'string' ? { kind: s(args.kind, 20) } : {}),
			...(typeof args.title === 'string' ? { title: s(args.title, 240) } : {}),
			...(typeof args.subtitle === 'string' ? { subtitle: s(args.subtitle, 600) } : {}),
			...(typeof args.body_html === 'string' ? { body_html: s(args.body_html, 180_000) } : {}),
			...(typeof args.source_url === 'string' ? { source_url: s(args.source_url, 1000) } : {}),
			...(typeof args.source_label === 'string' ? { source_label: s(args.source_label, 120) } : {}),
			...(meta ? { meta } : {})
		});
		if (!slide) throw new Error('Slide not found.');
		return { ok: true, url, slide };
	}),

	def('reorder_slides', 'Reorder slides in a Hub slide deck (by slug) or live meeting deck (by meeting_id).', {
		slug: S('Hub slide deck slug'), meeting_id: I('Meeting ID'),
		order: A('string', 'Ordered list of slide IDs')
	}, ['order'], async (env, v, args) => {
		const { owner, url } = await resolveSlideTarget(env, v, args, true);
		const order = Array.isArray(args.order) ? args.order.filter((x): x is string => typeof x === 'string') : [];
		if (!order.length) throw new Error('order must be a non-empty array of slide IDs.');
		await reorderOwnerSlides(env.DB, owner, order);
		return { ok: true, url, slides: await listOwnerSlides(env.DB, owner) };
	}),

	def('delete_slide', 'Delete a slide from a Hub slide deck (by slug) or live meeting deck (by meeting_id).', {
		slug: S('Hub slide deck slug'), meeting_id: I('Meeting ID'),
		id: S('Slide ID')
	}, ['id'], async (env, v, args) => {
		const { owner, url } = await resolveSlideTarget(env, v, args, true);
		const deleted = await deleteOwnerSlide(env, owner, reqStr(args, 'id', 80));
		if (!deleted) throw new Error('Slide not found.');
		return { ok: true, url, slides: await listOwnerSlides(env.DB, owner) };
	}),

	def('save_knowledge_page', 'Save updated markdown body for a Knowledge Base page (uses latest version id unless base is provided).',
		{ slug: S(), body: S(), note: S('Optional commit message'), base: I('Optional expected version_id for optimistic locking') },
		['slug', 'body'], async (env, _v, args, dispatch) => {
			const slug = reqStr(args, 'slug', 120);
			let base = n(args.base);
			if (base === null) {
				const page = await first<{ id: number }>(env.DB, "SELECT id FROM kb_pages WHERE slug = ? AND removed_at = ''", slug);
				if (!page) throw new Error('Knowledge page not found.');
				base = (await latestVersion(env.DB, page.id))?.id ?? 0;
			}
			return dispatch(`/handbook/${encodeURIComponent(slug)}?/save`, { body: typeof args.body === 'string' ? args.body : '', note: s(args.note, 200), base });
		}),

	post('remove_knowledge_page', 'Soft-remove a Knowledge Base page (execs only).',
		{ slug: S() }, ['slug'], (a) => [`/handbook/${encodeURIComponent(reqStr(a, 'slug', 120))}?/remove`], isExec),

	// ---------- Business / Exec: Outreach/Grants ----------
	def('list_contacts', 'List or search Outreach/Grants entries (execs and Business team only).',
		{ q: S('Optional search query'), status: S('Optional exact status filter'), kind: S('Optional exact kind filter') }, null,
		async (env, _v, args) => {
			const rows = await listOutreach(env.DB, { q: s(args.q, 100), status: s(args.status, 80), kind: s(args.kind, 80) });
			return { count: rows.length, contacts: rows };
		}, canRunBusiness),

	def('get_contact', 'Get one Outreach/Grants entry by ID (execs and Business team only).', { id: I() }, ['id'], async (env, _v, args) => {
		const row = await outreachById(env.DB, reqId(args));
		if (!row) throw new Error('Contact not found.');
		return { contact: row, url: `${env.APP_URL}/outreach/${row.id}` };
	}, canRunBusiness),

	def('create_contact', 'Add a new Outreach/Grants entry (execs and Business team only).', OUTREACH_PROPS, null, async (env, v, args) => {
		const form: Record<string, string> = {};
		for (const [k, val] of Object.entries(args)) if (typeof val === 'string') form[k] = val;
		const { values, error } = readOutreach(form);
		if (error === 'missing') throw new Error('Provide at least organization or name.');
		if (error === 'email') throw new Error('Invalid email address.');
		const id = await addOutreach(env.DB, values);
		if (id) {
			await recordEdit(env.DB, {
				entityType: 'outreach', entityId: id, action: 'create',
				summary: `Created ${values.organization || values.name || `contact #${id}`}`,
				after: await snapshotOutreach(env.DB, id), editor: v
			});
		}
		return { id, url: `${env.APP_URL}/outreach/${id}` };
	}, canRunBusiness),

	def('update_contact', 'Update an Outreach/Grants entry (execs and Business team only).',
		{ id: I(), fields: O(`Fields to update (${CONTACT_FIELDS.join(', ')})`) }, ['id', 'fields'],
		async (env, _v, args, dispatch) => {
			const cid = reqId(args);
			const existing = await outreachById(env.DB, cid);
			if (!existing) throw new Error('Contact not found.');
			const base: Record<string, string> = {};
			for (const k of CONTACT_FIELDS) base[k] = String((existing as Record<string, unknown>)[k] ?? '');
			return dispatch(`/outreach/${cid}?/save`, { ...base, ...strRecord(args.fields) });
		}, canRunBusiness),

	post('delete_contact', 'Delete a single Outreach/Grants entry by ID (execs and Business team only).',
		{ id: I() }, ['id'], (a) => [`/outreach/${reqId(a)}?/delete`], canRunBusiness),

	def('bulk_update_contacts', 'Bulk update status, priority, kind, owner, or region across multiple Outreach/Grants entries (execs and Business team only).',
		{ ids: A('integer', 'Contact IDs to update'), field: E(['status', 'priority', 'kind', 'owner', 'region']), value: S('New value (empty string clears)') },
		['ids', 'field', 'value'], async (env, v, args) => {
			const ids = reqIds(args), field = s(args.field, 40);
			if (!isBulkField(field)) throw new Error('field must be status, priority, kind, owner, or region.');
			const value = typeof args.value === 'string' ? args.value : '';
			const befores = await Promise.all(ids.map((id) => snapshotOutreach(env.DB, id)));
			const updated = await bulkUpdateOutreach(env.DB, ids, field, value);
			for (let i = 0; i < ids.length; i++) {
				if (!befores[i]) continue;
				await recordEdit(env.DB, {
					entityType: 'outreach', entityId: ids[i], action: 'bulk_update',
					summary: `Bulk set ${field} to "${value}" on ${befores[i]!.row.organization || befores[i]!.row.name || `contact #${ids[i]}`}`,
					before: befores[i], after: await snapshotOutreach(env.DB, ids[i]), editor: v
				});
			}
			return { updated, field };
		}, canRunBusiness),

	def('bulk_delete_contacts', 'Delete multiple Outreach/Grants entries by ID (execs and Business team only).',
		{ ids: A('integer', 'Contact IDs to delete') }, ['ids'], async (env, v, args) => {
			const ids = reqIds(args);
			const befores = await Promise.all(ids.map((id) => snapshotOutreach(env.DB, id)));
			const deleted = await bulkDeleteOutreach(env.DB, ids);
			for (let i = 0; i < ids.length; i++) {
				if (!befores[i]) continue;
				await recordEdit(env.DB, {
					entityType: 'outreach', entityId: ids[i], action: 'bulk_delete',
					summary: `Deleted ${befores[i]!.row.organization || befores[i]!.row.name || `contact #${ids[i]}`}`,
					before: befores[i], editor: v
				});
			}
			return { deleted };
		}, canRunBusiness),

	// ---------- Business / Exec: Website & Social ----------
	post('save_site_section', 'Save a website content section (execs and Business team only). Triggers website rebuild.',
		{ key: S('Section key (e.g. hero, links, team, ...)'), data: O('Section JSON object matching its schema'), note: S('Optional change note') },
		['key', 'data'], (a) => [`/site/${encodeURIComponent(reqStr(a, 'key', 80))}?/save`, { data: JSON.stringify(a.data ?? {}), note: s(a.note, 200) }], canRunBusiness),

	post('manage_social_post', 'Create, update, or delete a social media calendar post (execs and Business team only).',
		{ action: E(['add', 'save', 'delete']), fields: O('Post fields (id, title, platform, status, scheduled_for, caption, link, notes)') },
		['action', 'fields'], (a) => [`/site/posts?/${reqEnum(a, 'action', ['add', 'save', 'delete'])}`, strRecord(a.fields)], canRunBusiness),

	// ---------- Shared Inbox & Email Admin ----------
	def('list_inbox', 'List or search shared club inbox threads (execs and Business team).',
		{ folder: E(['open', 'done'], 'open (default) or done'), q: S('Optional search query'), limit: I('Max threads (1-100, default 25)') },
		null, async (env, _v, args) => {
			const folder = args.folder === 'done' ? 'done' : 'open', q = s(args.q, 200), limit = Math.min(100, Math.max(1, n(args.limit) ?? 25));
			const threads = (await threadList(env.DB, folder, q)).slice(0, limit);
			return { folder, q, count: threads.length, threads: threads.map((t) => ({ ...t, url: `${env.APP_URL}/email/${t.id}` })) };
		}, canRunBusiness),

	post('bulk_update_inbox', 'Bulk update shared inbox threads (done, open, read, unread).',
		{ ids: A('integer', 'Thread IDs'), op: E(['done', 'open', 'read', 'unread']) }, ['ids', 'op'],
		(a) => ['/email?/bulk', { id: reqIds(a).map(String), op: s(a.op, 20) }], canRunBusiness),

	post('bulk_update_tasks', 'Bulk update tasks (done, open, in_progress, drop, or move due_date).',
		{ ids: A('integer', 'Task IDs'), op: E(['done', 'open', 'in_progress', 'drop', 'due']), due_date: S('YYYY-MM-DD (required when op is due)') },
		['ids', 'op'], (a) => ['/tasks?/bulk', { id: reqIds(a).map(String), op: s(a.op, 20), due_date: s(a.due_date, 20) }]),

	def('get_inbox_thread', 'Read all messages in a shared club inbox thread (execs and Business team).',
		{ thread_id: I('Inbox thread ID') }, ['thread_id'], async (env, _v, args) => {
			const thread = await threadById(env.DB, reqId(args, 'thread_id'));
			if (!thread) throw new Error('Thread not found.');
			const messages = await threadMessages(env.DB, thread.id);
			return {
				thread: { ...thread, url: `${env.APP_URL}/email/${thread.id}` },
				messages: messages.map((m) => ({
					id: m.id, direction: m.direction, from_name: m.from_name, from_email: m.from_email,
					to: m.to_emails, cc: m.cc_emails, bcc: m.bcc_emails, subject: m.subject,
					text: m.text, sender: m.sender, error: m.error, created_at: m.created_at,
					files: m.files.filter((f) => !f.inline).map((f) => ({ id: f.id, name: f.name, size: f.size }))
				}))
			};
		}, canRunBusiness),

	def('send_email', 'Send a new email from the club address (team@agenticaiuw.com) (execs and Business team).', {
		to: S('Comma-separated recipient addresses'), cc: S('Optional comma-separated Cc addresses'), bcc: S('Optional comma-separated Bcc addresses'),
		audience: E(['members', 'students'], 'Optional private-Bcc group: members or students'),
		all_members: B('Shorthand for audience="members"'), subject: S('Email subject'), text: S('Plain-text email body')
	}, ['subject', 'text'], async (env, v, args) => {
		const to = addressList(s(args.to, 2000)), cc = addressList(s(args.cc, 2000)), bcc = addressList(s(args.bcc, 20_000));
		const subject = reqStr(args, 'subject', 500), text = reqStr(args, 'text', 50_000);
		if (!to || !cc || !bcc) throw new Error('Check the To, Cc and Bcc addresses.');
		const ccOnly = cc.filter((e) => !to.includes(e));
		const aud = audienceOf(args);
		const groupBcc = aud === 'students' ? await studentAudienceEmails(env.DB, env.MAIL_FROM) : aud === 'members' ? await activeMemberEmails(env.DB, env.MAIL_FROM) : [];
		const bccOnly = [...new Set([...bcc, ...groupBcc])].filter((e) => !to.includes(e) && !ccOnly.includes(e));
		if (!recipientsOk(to, ccOnly, bccOnly)) throw new Error('Provide at least one valid To or Bcc recipient (at most 50 visible addresses).');
		const res = await sendNewMessage(env, v.id, subject, { to, cc: ccOnly, bcc: bccOnly, text, files: [] }, env.TIMEZONE);
		if (!res.ok) throw new Error(res.error ?? 'Email failed to send.');
		return { ok: true, thread_id: res.threadId, url: res.threadId ? `${env.APP_URL}/email/${res.threadId}` : undefined };
	}, canRunBusiness),

	post('reply_or_forward_email', 'Reply to or forward an inbox thread (execs and Business team).', {
		thread_id: I(), mode: E(['reply', 'forward']), of_message_id: I('Optional specific message ID in the thread'),
		to: S(), cc: S(), bcc: S(), text: S(), mark_done: B('Mark thread done after sending (default true)')
	}, ['thread_id', 'to', 'text'], (a) => [`/email/${reqId(a, 'thread_id')}?/send`, {
		mode: a.mode === 'forward' ? 'forward' : 'reply',
		...(n(a.of_message_id) ? { of: n(a.of_message_id)! } : {}),
		to: s(a.to, 2000), cc: s(a.cc, 2000), bcc: s(a.bcc, 2000), text: s(a.text, 50_000),
		...(a.mark_done !== false ? { done: 'on' } : {})
	}], canRunBusiness),

	post('schedule_email', 'Schedule a new email or thread reply/forward at a club-time YYYY-MM-DDTHH:MM timestamp (execs and Business team).', {
		thread_id: I('Omit for a new email; set for a reply/forward'), mode: E(['reply', 'forward']),
		to: S(), cc: S(), bcc: S(), audience: E(['members', 'students'], 'Optional private-Bcc group for new emails'),
		all_members: B('Shorthand for audience="members"'), subject: S('Required for new emails'),
		text: S(), send_at: S('Club local time YYYY-MM-DDTHH:MM')
	}, ['text', 'send_at'], (a) => {
		const tid = n(a.thread_id), aud = audienceOf(a);
		return [tid ? `/email/${tid}?/schedule` : '/email/new?/schedule', {
			...(tid ? { mode: a.mode === 'forward' ? 'forward' : 'reply' } : { subject: s(a.subject, 500) }),
			to: s(a.to, 2000), cc: s(a.cc, 2000), bcc: s(a.bcc, 20_000),
			...(!tid && aud ? { audience: aud } : {}),
			text: s(a.text, 50_000), send_at: s(a.send_at, 20)
		}];
	}, canRunBusiness),

	post('update_inbox_thread', 'Mark an inbox thread done, reopen it, mark it unread, or cancel a scheduled message (execs and Business team).',
		{ thread_id: I(), action: E(['done', 'reopen', 'unread', 'cancel']), scheduled_id: I('Required when action is cancel') },
		['thread_id', 'action'], (a) => {
			const tid = reqId(a, 'thread_id'), action = reqEnum(a, 'action', ['done', 'reopen', 'unread', 'cancel']);
			return [`/email/${tid}?/${action}`, action === 'cancel' ? { scheduled: n(a.scheduled_id) ?? '' } : {}];
		}, canRunBusiness),

	post('run_email_admin', 'Trigger a Hub email admin action: test, run (daily reminders), digest (exec digest), or invite (sign-in invites) (execs only).',
		{ action: E(['test', 'run', 'digest', 'invite']) }, ['action'],
		(a) => [`/email?/${reqEnum(a, 'action', ['test', 'run', 'digest', 'invite'])}`], isExec),

	// ---------- Enforced Mid-Term Decisions ----------
	def('list_decisions', 'List binding mid-term club and team Decisions (defaults to active enforced rules).', {
		status: E(['active', 'proposed', 'past', 'all'], 'Defaults to active'),
		scope: E(['club', 'all_leads', 'exec', 'team', 'all']), team_id: I('Optional team ID filter')
	}, null, async (env, v, args) => {
		const rawSt = s(args.status, 20) || 'active', rawSc = s(args.scope, 20) || 'all';
		const status = (['active', 'proposed', 'past', 'all'].includes(rawSt) ? rawSt : 'active') as 'active' | 'proposed' | 'past' | 'all';
		const scope = (['club', 'all_leads', 'exec', 'team', 'all'].includes(rawSc) ? rawSc : 'all') as 'club' | 'all_leads' | 'exec' | 'team' | 'all';
		const rows = await listVisibleDecisions(env.DB, v, { status, scope, teamId: n(args.team_id) ?? undefined, limit: 100 });
		return rows.map((d) => ({
			id: d.id, title: d.title, rule: d.rule, scope: d.scope, team_id: d.team_id, team_name: d.team_name,
			status: d.status, owner_name: d.owner_name, decided_on: d.decided_on, review_on: d.review_on,
			vote_summary: d.vote_summary, decided_how: d.decided_how, url: `${env.APP_URL}/decisions/${d.id}`
		}));
	}),

	def('get_decision', 'Get full details of a Decision, including its binding rule, rationale, majority status, and votes.',
		{ id: I('Decision ID') }, ['id'], async (env, v, args) => {
			const d = await getDecisionById(env.DB, v, reqId(args));
			if (!d) throw new Error('Decision not found.');
			const votes = await listDecisionVotes(env.DB, d.id);
			return {
				...d, url: `${env.APP_URL}/decisions/${d.id}`, stats: computeVoteStats(votes),
				votes: votes.map((row) => ({ member_id: row.member_id, name: row.member_name, vote: row.vote, reason: row.reason, voted_at: row.voted_at }))
			};
		}),

	def('create_decision', 'Propose a new binding Decision (or propose overturning an active decision via replaces_id). President may set president_immediate=true.', {
		title: S(), rule: S('Exact binding rule statement'), rationale: S('Why this decision is needed'),
		scope: E(['club', 'all_leads', 'exec', 'team']), team_id: I(), owner_id: I(),
		review_on: S('Optional YYYY-MM-DD review date'), replaces_id: I('Optional active Decision ID this proposal would overturn'),
		vote_reason: S('Optional reason on your opening vote'), president_immediate: B('President only: enforce immediately')
	}, ['title'], async (env, v, args) => {
		const title = reqStr(args, 'title', 200), replacesId = n(args.replaces_id);
		const common = { title, rule: s(args.rule, 4000), rationale: s(args.rationale, 4000), reviewOn: s(args.review_on, 20), creatorVoteReason: s(args.vote_reason, 500) };
		if (replacesId) {
			const res = await proposeOrApplyOverturn(env.DB, v, replacesId, { ...common, presidentImmediate: !!args.president_immediate }, env.TIMEZONE);
			return { id: res.newId, status: res.status, url: `${env.APP_URL}/decisions/${res.newId}` };
		}
		const created = await createDecision(env.DB, v, {
			...common, scope: normalizeScope(args.scope), teamId: n(args.team_id),
			status: args.president_immediate ? 'active' : 'proposed', ownerId: n(args.owner_id)
		}, env.TIMEZONE);
		return { ...created, url: `${env.APP_URL}/decisions/${created.id}` };
	}),

	def('vote_decision', 'Record or update your Yes, Refine, or No vote on a Decision (written reasoning is required).',
		{ id: I('Decision ID'), vote: E(['yes', 'refine', 'no', 'agree', 'tweak', 'disagree']), reason: S('Required reasoning') },
		['id', 'vote', 'reason'], async (env, v, args) => {
			const did = reqId(args);
			return { id: did, stats: await castDecisionVote(env.DB, v, did, s(args.vote, 20), s(args.reason, 600)), url: `${env.APP_URL}/decisions/${did}` };
		}),

	def('resolve_decision', 'Decide Yes on a Proposed Decision (requires majority >50% Yes, or President authority) or retire/veto a Decision.',
		{ id: I('Decision ID'), action: E(['confirm', 'retire']), note: S('Optional note when retiring or vetoing') },
		['id', 'action'], async (env, v, args) => {
			const did = reqId(args);
			const updated = s(args.action, 20) === 'confirm'
				? await confirmDecision(env.DB, v, did, env.TIMEZONE)
				: await retireOrVetoDecision(env.DB, v, did, s(args.note, 500));
			return { id: updated.id, status: updated.status, decided_how: updated.decided_how, url: `${env.APP_URL}/decisions/${updated.id}` };
		}),

	// ---------- Announcements, Scoped Comments, Discord Sync & GitHub ----------
	def('list_announcements', 'List club and team announcements stored in The Hub.',
		{ team_id: I('Optional team ID filter'), limit: I('Max announcements (default 30)') }, null, async (env, v, args) => {
			const rows = await listAnnouncements(env.DB, v, { teamId: n(args.team_id), limit: n(args.limit) ?? 30 });
			return { announcements: rows.map((a) => ({ ...a, url: `${env.APP_URL}/announcements/${a.id}` })) };
		}),

	def('get_announcement', 'Get one announcement and its scoped comments.',
		{ id: I('Announcement ID') }, ['id'], async (env, v, args) => {
			const ann = await getAnnouncement(env.DB, v, reqId(args));
			if (!ann) throw new Error('Announcement not found.');
			const comments = await listComments(env.DB, 'announcement', ann.id);
			return { ...ann, comments, url: `${env.APP_URL}/announcements/${ann.id}` };
		}),

	def('create_announcement', 'Publish an announcement in The Hub (execs can post club-wide or to any team; leads to teams they lead) and optionally mirror it to Discord.',
		{ title: S(), body: S('Markdown body'), team_id: I('Optional team ID (omit for club-wide)'), pinned: B('Exec only: pin to top'), post_to_discord: B('Also mirror to configured Discord webhook') },
		['title', 'body'], async (env, v, args) => {
			const res = await createAnnouncement(env, v, {
				title: reqStr(args, 'title', 200),
				body: reqStr(args, 'body', 15_000),
				teamId: n(args.team_id),
				pinned: !!args.pinned,
				postToDiscord: !!args.post_to_discord
			});
			return { ...res, url: `${env.APP_URL}/announcements/${res.id}` };
		}),

	def('edit_announcement', 'Edit an existing announcement (author or exec).',
		{ id: I('Announcement ID'), title: S(), body: S(), pinned: B() }, ['id'], async (env, v, args) => {
			const annId = reqId(args);
			await updateAnnouncement(env.DB, v, annId, {
				...(args.title !== undefined ? { title: s(args.title, 200) } : {}),
				...(args.body !== undefined ? { body: s(args.body, 15_000) } : {}),
				...(args.pinned !== undefined ? { pinned: !!args.pinned } : {})
			});
			return { ok: true, id: annId, url: `${env.APP_URL}/announcements/${annId}` };
		}),

	def('delete_announcement', 'Delete an announcement (author or exec).',
		{ id: I('Announcement ID') }, ['id'], async (env, v, args) => {
			const annId = reqId(args);
			await deleteAnnouncement(env.DB, v, annId);
			return { ok: true, id: annId };
		}),

	def('mirror_announcement_to_discord', 'Mirror an existing Hub announcement to the configured Discord webhook.',
		{ id: I('Announcement ID') }, ['id'], async (env, v, args) => {
			const annId = reqId(args);
			return { id: annId, ...(await mirrorAnnouncementToDiscord(env, v, annId)), url: `${env.APP_URL}/announcements/${annId}` };
		}),

	def('list_comments', 'List scoped discussion comments on a decision, knowledge base doc (page ID or slug), or announcement.',
		{ entity_type: E(['decision', 'kb', 'announcement']), entity_id: S('Decision ID, announcement ID, or KB page ID/slug') },
		['entity_type', 'entity_id'], async (env, v, args) => {
			const type = reqEnum(args, 'entity_type', ['decision', 'kb', 'announcement']) as HubCommentEntity;
			let eid = reqStr(args, 'entity_id', 160);
			if (type === 'decision' && !(await getDecisionById(env.DB, v, Number(eid) || 0))) throw new Error('Decision not found.');
			if (type === 'announcement' && !(await getAnnouncement(env.DB, v, Number(eid) || 0))) throw new Error('Announcement not found.');
			if (type === 'kb') {
				const page = /^\d+$/.test(eid)
					? await first<{ id: number; audience: string; team_id: number | null }>(env.DB, "SELECT id, audience, team_id FROM kb_pages WHERE id = ? AND removed_at = ''", Number(eid))
					: await first<{ id: number; audience: string; team_id: number | null }>(env.DB, "SELECT id, audience, team_id FROM kb_pages WHERE slug = ? AND removed_at = ''", eid);
				if (!page || !canRead(v, page as Parameters<typeof canRead>[1])) throw new Error('Document not found.');
				eid = String(page.id);
			}
			return { entity_type: type, entity_id: eid, comments: await listComments(env.DB, type, eid) };
		}),

	def('add_comment', 'Add a scoped comment to a decision, knowledge base doc (page ID or slug), or announcement.',
		{ entity_type: E(['decision', 'kb', 'announcement']), entity_id: S('Decision ID, announcement ID, or KB page ID/slug'), body: S('Comment text (Markdown)') },
		['entity_type', 'entity_id', 'body'], async (env, v, args) => {
			const type = reqEnum(args, 'entity_type', ['decision', 'kb', 'announcement']) as HubCommentEntity;
			let eid = reqStr(args, 'entity_id', 160);
			if (type === 'decision' && !(await getDecisionById(env.DB, v, Number(eid) || 0))) throw new Error('Decision not found.');
			if (type === 'announcement' && !(await getAnnouncement(env.DB, v, Number(eid) || 0))) throw new Error('Announcement not found.');
			if (type === 'kb') {
				const page = /^\d+$/.test(eid)
					? await first<{ id: number; audience: string; team_id: number | null }>(env.DB, "SELECT id, audience, team_id FROM kb_pages WHERE id = ? AND removed_at = ''", Number(eid))
					: await first<{ id: number; audience: string; team_id: number | null }>(env.DB, "SELECT id, audience, team_id FROM kb_pages WHERE slug = ? AND removed_at = ''", eid);
				if (!page || !canRead(v, page as Parameters<typeof canRead>[1])) throw new Error('Document not found.');
				eid = String(page.id);
			}
			const cid = await addComment(env.DB, v, type, eid, reqStr(args, 'body', 5000));
			return { ok: true, id: cid, entity_type: type, entity_id: eid };
		}),

	def('delete_comment', 'Delete a scoped comment (author or exec).',
		{ id: I('Comment ID') }, ['id'], async (env, v, args) => ({ ok: await deleteComment(env.DB, v, reqId(args)) })),

	def('list_github_items', 'List synced GitHub PRs and issues from club repositories.',
		{ repo: S('Optional owner/repo filter'), kind: E(['pr', 'issue']), state: E(['open', 'closed', 'merged']), member_id: I('Filter by matched Hub member ID'), q: S('Search query'), limit: I('Max items (default 30)') },
		null, async (env, v, args) => ({
			items: await listGithubItems(env.DB, {
				repo: s(args.repo, 120) || undefined,
				kind: args.kind === 'pr' || args.kind === 'issue' ? args.kind : undefined,
				state: s(args.state, 20) || undefined,
				memberId: n(args.member_id) ?? undefined,
				q: s(args.q, 120) || undefined,
				limit: n(args.limit) ?? 30,
				includePrivate: isExec(v)
			})
		})),

	def('sync_github', 'Sync PRs and issues from configured GitHub repositories now (exec only).',
		{}, null, async (env) => syncGithubRepos(env, { force: true }), isExec),

	def('list_discord_channels', 'List synced Discord server channels in The Hub archive (regular members see public channels; execs see all).',
		{}, null, async (env, v) => ({ channels: await listDiscordChannels(env.DB, v) })),

	def('search_discord_messages', 'List or search synced Discord server messages in The Hub archive.',
		{ channel_id: S('Optional Discord channel ID'), q: S('Optional search query'), member_id: I('Filter by Hub member ID'), before_id: S('Optional message ID cursor for older messages'), limit: I('Max messages (default 40)') },
		null, async (env, v, args) => ({
			messages: await listDiscordMessages(env.DB, v, {
				channelId: s(args.channel_id, 40) || undefined,
				q: s(args.q, 200) || undefined,
				memberId: n(args.member_id) ?? undefined,
				beforeId: s(args.before_id, 40) || undefined,
				limit: n(args.limit) ?? 40
			})
		})),

	def('sync_discord_archive', 'Start or check Badger Bot full Discord server history backfill into The Hub (exec only).',
		{ force: B('Re-scan all channels from scratch'), status_only: B('Check backfill progress without restarting') },
		null, async (env, _v, args) => triggerDiscordArchiveBackfill(env, { force: !!args.force, statusOnly: !!args.status_only }), isExec),

	def('list_github_repos', 'List all mirrored repositories in the club GitHub organization.',
		{}, null, async (env, v) => ({ repos: await listGithubRepos(env.DB, { includePrivate: isExec(v) }) })),

	def('list_github_commits', 'List recent synced GitHub commits across org repositories.',
		{ repo: S('Optional owner/repo filter'), member_id: I('Optional Hub member ID filter'), limit: I('Max commits (default 30)') },
		null, async (env, v, args) => ({
			commits: await listGithubCommits(env.DB, { repo: s(args.repo, 120) || undefined, memberId: n(args.member_id) ?? undefined, limit: n(args.limit) ?? 30, includePrivate: isExec(v) })
		})),

	def('list_github_files', 'List mirrored files in a synced GitHub repository.',
		{ repo: S('Repository full_name, e.g. agenticaiuw/hive'), q: S('Optional path/snippet filter'), limit: I('Max files (default 200)') },
		['repo'], async (env, v, args) => ({
			files: await listGithubFiles(env.DB, reqStr(args, 'repo', 120), s(args.q, 120) || undefined, n(args.limit) ?? 200, isExec(v))
		})),

	def('read_github_file', 'Read the mirrored source text of a file in a synced GitHub repository.',
		{ repo: S('Repository full_name, e.g. agenticaiuw/hive'), path: S('File path inside repo') },
		['repo', 'path'], async (env, v, args) => {
			const res = await readGithubFile(env, reqStr(args, 'repo', 120), reqStr(args, 'path', 400), isExec(v));
			if (!res) throw new Error('File not found in mirrored repository.');
			return res;
		}),

	def('sync_github_org', 'Mirror all repositories, commits, READMEs, PRs/issues, and source files from the configured GitHub organization (exec only).',
		{ org: S('Optional org override (default agenticaiuw)'), repo: S('Optional single owner/repo to sync'), max_files: I('Max text files to cache into R2 this run (default 100)') },
		null, async (env, _v, args) => syncGithubOrg(env, { force: true, org: s(args.org, 80) || undefined, repoFilter: s(args.repo, 120) || undefined, maxFilesPerRun: n(args.max_files) ?? 100 }), isExec),

	def('sync_discord_roles', 'Push Hub roles and team memberships to Discord via Badger Bot (exec only).',
		{ member_id: I('Optional single member ID to sync'), dry_run: B('Preview changes without modifying Discord roles') },
		null, async (env, _v, args) => syncDiscordRoles(env, { memberId: n(args.member_id) ?? undefined, dryRun: !!args.dry_run }), isExec),

	def('get_integrations_config', 'Read Discord role sync, webhook (masked), and GitHub integration settings and last sync status (exec only).',
		{}, null, async (env) => {
			const [cfg, status] = await Promise.all([loadIntegrationsConfig(env.DB), loadIntegrationsStatus(env.DB)]);
			return {
				badger_url: cfg.badger_url || (env.BADGER_URL ? '(env secret)' : ''),
				discord_exec_role: cfg.discord_exec_role,
				discord_lead_role: cfg.discord_lead_role,
				discord_member_role: cfg.discord_member_role,
				team_roles: cfg.team_roles,
				discord_announcements_webhook: maskWebhookUrl(cfg.discord_announcements_webhook),
				team_webhooks: Object.fromEntries(Object.entries(cfg.team_webhooks).map(([k, u]) => [k, maskWebhookUrl(u)])),
				github_org: cfg.github_org,
				github_repos: cfg.github_repos,
				status
			};
		}, isExec),

	def('update_integrations_config', 'Update Discord role names, Badger URL, Discord webhook URLs, or GitHub repos (exec only).',
		{
			badger_url: S('Badger Bot Worker HTTPS URL'),
			discord_exec_role: S(), discord_lead_role: S(), discord_member_role: S(),
			team_roles: O('Map of team_id -> Discord role name'),
			discord_announcements_webhook: S('Discord webhook URL or empty string to clear'),
			team_webhooks: O('Map of team_id -> Discord webhook URL'),
			github_org: S('GitHub organization name (default agenticaiuw)'),
			github_repos: A('string', 'List of owner/repo strings')
		}, null, async (env, v, args) => {
			const cur = await loadIntegrationsConfig(env.DB);
			const nextTeamRoles = args.team_roles && typeof args.team_roles === 'object' && !Array.isArray(args.team_roles)
				? Object.fromEntries(Object.entries(args.team_roles as Record<string, unknown>).map(([k, val]) => [k, String(val ?? '')]))
				: cur.team_roles;
			const nextTeamHooks = args.team_webhooks && typeof args.team_webhooks === 'object' && !Array.isArray(args.team_webhooks)
				? Object.fromEntries(Object.entries(args.team_webhooks as Record<string, unknown>).map(([k, val]) => [k, String(val ?? '')]))
				: cur.team_webhooks;
			const clubHook = args.discord_announcements_webhook !== undefined ? s(args.discord_announcements_webhook, 400) : cur.discord_announcements_webhook;
			if (clubHook && !isDiscordWebhookUrl(clubHook)) throw new Error('discord_announcements_webhook must be a valid Discord webhook URL.');
			const saved = await saveIntegrationsConfig(env.DB, {
				badger_url: isOwner(v) && args.badger_url !== undefined ? s(args.badger_url, 300) : cur.badger_url,
				discord_exec_role: args.discord_exec_role !== undefined ? s(args.discord_exec_role, 80) : cur.discord_exec_role,
				discord_lead_role: args.discord_lead_role !== undefined ? s(args.discord_lead_role, 80) : cur.discord_lead_role,
				discord_member_role: args.discord_member_role !== undefined ? s(args.discord_member_role, 80) : cur.discord_member_role,
				team_roles: nextTeamRoles,
				discord_announcements_webhook: clubHook,
				team_webhooks: nextTeamHooks,
				github_org: args.github_org !== undefined ? s(args.github_org, 80) : cur.github_org,
				github_repos: args.github_repos !== undefined ? normalizeGithubRepos(args.github_repos as string[]) : cur.github_repos
			});
			return { ok: true, github_repos: saved.github_repos, discord_exec_role: saved.discord_exec_role, discord_lead_role: saved.discord_lead_role };
		}, isExec),

	// ---------- Universal Hub Action Fallback ----------
	post('hub_post', 'Invoke any Hub POST route or SvelteKit form action (e.g. "/forms/club-needs?/submit") with form fields as the authenticated member.',
		{ path: S('Same-site route path starting with /'), fields: O('Key-value form fields to submit') }, ['path'],
		(a) => {
			const path = s(a.path, 500);
			if (!isSafeHubPath(path, 'https://hub.internal')) throw new Error('Invalid Hub path.');
			return [path, strRecord(a.fields)];
		})
];

const BLOCKED_HUB_POST = /^\/(mcp|api\/bot|logout)(\/|$)/i;

/** Strictly same-origin Hub path check: blocks protocol-relative `//`, backslashes, dot-segments, control chars, and internal auth routes. */
export function isSafeHubPath(path: string, origin: string): boolean {
	if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || /(^|\/)\.\.(\/|$|\?|#)/.test(path) || /[\u0000-\u001f\u007f]/.test(path)) return false;
	try {
		const u = new URL(path, origin);
		return u.origin === origin && !BLOCKED_HUB_POST.test(u.pathname);
	} catch {
		return false;
	}
}

export function createMcpDispatch(
	event: { fetch: typeof fetch; url: URL },
	headers: Record<string, string> = { Accept: 'application/json' }
): McpDispatch {
	return async (path, fields = {}) => {
		if (!isSafeHubPath(path, event.url.origin)) throw new Error('Invalid Hub path.');
		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) {
			if (v === undefined || v === null) continue;
			if (Array.isArray(v)) {
				for (const item of v) if (item !== undefined && item !== null) body.append(k, String(item));
			} else if (typeof v === 'boolean') {
				if (v) body.append(k, '1');
			} else {
				body.append(k, String(v));
			}
		}
		const target = new URL(path, event.url.origin);
		const res = await event.fetch(`${target.pathname}${target.search}`, {
			method: 'POST',
			headers,
			body,
			redirect: 'manual'
		});
		const loc = res.headers.get('Location') ?? '';
		if (res.status >= 300 && res.status < 400 && loc) {
			const u = new URL(loc, event.url.origin);
			const errKey = u.searchParams.get('error');
			if (errKey) throw new Error(ERRORS[errKey] ?? `Action failed (${errKey}).`);
			const okKey = u.searchParams.get('ok');
			return { ok: true, notice: (okKey && FLASH[okKey]) || 'Done.', location: u.pathname + u.search };
		}
		if (!res.ok) {
			const text = (await res.text().catch(() => '')).slice(0, 300);
			throw new Error(text || `Action failed (${res.status}).`);
		}
		return (res.headers.get('Content-Type') ?? '').includes('application/json') ? await res.json() : { ok: true, status: res.status };
	};
}

/** Tools this viewer is allowed to see and call. */
export function availableTools(v: Viewer): McpToolDef[] {
	return TOOLS.filter((t) => !t.allow || t.allow(v)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export type JsonRpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Args };
export type JsonRpcResponse = { jsonrpc: '2.0'; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

const ok = (id: string | number | null, result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id, result });
const err = (id: string | number | null, code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });
const defaultDispatch: McpDispatch = async () => { throw new Error('Action dispatch is not configured in this context.'); };

/** Handles one JSON-RPC 2.0 MCP message; returns null for notifications (no id). */
export async function handleMcpMessage(env: Env, v: Viewer, msg: JsonRpcRequest, dispatch: McpDispatch = defaultDispatch): Promise<JsonRpcResponse | null> {
	if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
		return err(null, -32600, 'Invalid JSON-RPC 2.0 request.');
	}
	const isNotification = msg.id === undefined, id = msg.id ?? null;
	if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') return null;
	if (msg.method === 'initialize') {
		return ok(id, {
			protocolVersion: MCP_PROTOCOL_VERSION,
			capabilities: { tools: { listChanged: false } },
			serverInfo: { name: 'agenticaiuw-hub', version: '1.0.0' },
			instructions: 'Connected to the Agentic AI UW Hub as the authenticated member. Every Hub UI action is available via typed tools or hub_post, enforcing your exact role and team permissions.'
		});
	}
	if (msg.method === 'ping') return ok(id, {});
	if (msg.method === 'tools/list') return ok(id, { tools: availableTools(v) });
	if (msg.method === 'tools/call') {
		const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
		const rawArgs = msg.params?.arguments;
		const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Args) : {};
		const tool = TOOLS.find((t) => t.name === name);
		if (!tool || (tool.allow && !tool.allow(v))) return err(id, -32602, `Unknown or unauthorized tool: ${name}`);
		try {
			const data = await tool.run(env, v, args, dispatch);
			return ok(id, { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data });
		} catch (e) {
			return ok(id, { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true });
		}
	}
	return isNotification ? null : err(id, -32601, `Method not found: ${msg.method}`);
}
