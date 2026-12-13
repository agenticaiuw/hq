import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { availableTools, handleMcpMessage, MCP_PROTOCOL_VERSION } from '../src/lib/server/mcp.ts';
import type { Env, Viewer } from '../src/lib/types.ts';

function fakeEnv() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, role TEXT NOT NULL DEFAULT 'member', title TEXT NOT NULL DEFAULT '', discord TEXT NOT NULL DEFAULT '', major TEXT NOT NULL DEFAULT '', github TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, is_owner INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'project', description TEXT NOT NULL DEFAULT '', archived INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE team_members (team_id INTEGER NOT NULL, member_id INTEGER NOT NULL, is_lead INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', can_manage_page INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', assignee_id INTEGER NOT NULL, assigned_by INTEGER, team_id INTEGER, meeting_id INTEGER, group_id INTEGER, due_date TEXT NOT NULL, due_time TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', urgent INTEGER NOT NULL DEFAULT 0, reminders TEXT NOT NULL DEFAULT 'assigned,before,due,after', repeat_days INTEGER NOT NULL DEFAULT 0, repeat_until TEXT, repeated INTEGER NOT NULL DEFAULT 0, completed_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
		CREATE TABLE task_events (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, actor_id INTEGER, kind TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
		CREATE TABLE outreach (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '', organization TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '', region TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '', link TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT '', amount TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
		CREATE TABLE meetings (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'meeting', title TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL DEFAULT '', end_time TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', host_id INTEGER, cohost_id INTEGER, all_leads INTEGER NOT NULL DEFAULT 0, created_by INTEGER, agenda TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');
		CREATE TABLE meeting_teams (meeting_id INTEGER NOT NULL, team_id INTEGER NOT NULL);
		CREATE TABLE meeting_invites (meeting_id INTEGER NOT NULL, member_id INTEGER NOT NULL);
		CREATE TABLE attendance (meeting_id INTEGER NOT NULL, member_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'present');
		CREATE TABLE meeting_checklist (id INTEGER PRIMARY KEY, meeting_id INTEGER NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0, created_by INTEGER, created_at TEXT NOT NULL DEFAULT '');
		CREATE TABLE meeting_decisions (id INTEGER PRIMARY KEY, meeting_id INTEGER NOT NULL, question TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', kb_slug TEXT NOT NULL DEFAULT '', kb_title TEXT NOT NULL DEFAULT '', decided_by INTEGER, created_at TEXT NOT NULL DEFAULT '');
		INSERT INTO members (id, name, email, role) VALUES (1, 'Evan Exec', 'evan@wisc.edu', 'exec'), (2, 'Sam Member', 'sam@wisc.edu', 'member');
		INSERT INTO teams (id, name, kind) VALUES (1, 'Exec Board', 'exec'), (2, 'Hardware', 'project');
		INSERT INTO team_members (team_id, member_id) VALUES (2, 2);
		INSERT INTO meetings (id, team_id, kind, title, date, created_by) VALUES (12, 2, 'meeting', 'Hardware Sync', '2026-11-22', 1);
		INSERT INTO meeting_teams (meeting_id, team_id) VALUES (12, 2);
	`);
	const prepare = (q: string) => {
		let params: unknown[] = [];
		const stmt = {
			bind: (...p: unknown[]) => ((params = p), stmt),
			all: async () => ({ results: sql.prepare(q).all(...(params as never[])) }),
			first: async () => sql.prepare(q).get(...(params as never[])) ?? null,
			run: async () => {
				const res = sql.prepare(q).run(...(params as never[]));
				return { meta: { changes: Number(res.changes), last_row_id: Number(res.lastInsertRowid) } };
			}
		};
		return stmt;
	};
	const db = { prepare, batch: async (stmts: { run: () => Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run())) };
	const env = {
		DB: db as unknown as D1Database,
		APP_URL: 'https://hub.agenticaiuw.com',
		MAIL_FROM: 'team@agenticaiuw.com',
		MAIL_FROM_NAME: 'Agentic AI UW',
		DEV_MODE: '1',
		TIMEZONE: 'America/Chicago'
	} as Env;
	return { env, sql };
}

const execViewer: Viewer = {
	id: 1,
	name: 'Evan Exec',
	email: 'evan@wisc.edu',
	role: 'exec',
	title: 'President',
	discord: '',
	active: 1,
	teamIds: new Set([1]),
	leadOf: new Set(),
	business: true
};

const memberViewer: Viewer = {
	id: 2,
	name: 'Sam Member',
	email: 'sam@wisc.edu',
	role: 'member',
	title: '',
	discord: '',
	active: 1,
	teamIds: new Set([2]),
	leadOf: new Set(),
	business: false
};

test('MCP initialize, ping, and role-scoped tools/list work', async () => {
	const { env } = fakeEnv();
	const init = await handleMcpMessage(env, memberViewer, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
	assert.equal((init?.result as { protocolVersion: string }).protocolVersion, MCP_PROTOCOL_VERSION);

	const notif = await handleMcpMessage(env, memberViewer, { jsonrpc: '2.0', method: 'notifications/initialized' });
	assert.equal(notif, null);

	const memberTools = availableTools(memberViewer).map((t) => t.name);
	assert.ok(memberTools.includes('me'));
	assert.ok(memberTools.includes('list_tasks'));
	assert.ok(!memberTools.includes('list_inbox'));
	assert.ok(!memberTools.includes('send_email'));
	assert.ok(!memberTools.includes('list_contacts'));

	const execTools = availableTools(execViewer).map((t) => t.name);
	assert.ok(execTools.includes('list_inbox'));
	assert.ok(execTools.includes('send_email'));
	assert.ok(execTools.includes('list_contacts'));

	// Unauthorized tool call is refused with JSON-RPC error.
	const denied = await handleMcpMessage(env, memberViewer, {
		jsonrpc: '2.0',
		id: 2,
		method: 'tools/call',
		params: { name: 'list_inbox', arguments: {} }
	});
	assert.equal(denied?.error?.code, -32602);
});

test('MCP tools enforce team visibility and allow members to manage their own tasks and execs to manage contacts', async () => {
	const { env } = fakeEnv();
	// Member sees only Hardware, not Exec Board.
	const mTeamsRes = await handleMcpMessage(env, memberViewer, {
		jsonrpc: '2.0',
		id: 1,
		method: 'tools/call',
		params: { name: 'list_teams', arguments: {} }
	});
	const mTeams = (mTeamsRes?.result as { structuredContent: { teams: { name: string }[] } }).structuredContent.teams;
	assert.deepEqual(mTeams.map((t) => t.name), ['Hardware']);

	// Exec can create, bulk update, and bulk delete contacts via MCP.
	const c1 = await handleMcpMessage(env, execViewer, {
		jsonrpc: '2.0',
		id: 2,
		method: 'tools/call',
		params: { name: 'create_contact', arguments: { organization: 'Acme Corp', status: 'New' } }
	});
	const id1 = (c1?.result as { structuredContent: { id: number } }).structuredContent.id;
	assert.ok(id1 > 0);

	const upd = await handleMcpMessage(env, execViewer, {
		jsonrpc: '2.0',
		id: 3,
		method: 'tools/call',
		params: { name: 'bulk_update_contacts', arguments: { ids: [id1], field: 'status', value: 'Contacted' } }
	});
	assert.equal((upd?.result as { structuredContent: { updated: number } }).structuredContent.updated, 1);

	const del = await handleMcpMessage(env, execViewer, {
		jsonrpc: '2.0',
		id: 4,
		method: 'tools/call',
		params: { name: 'bulk_delete_contacts', arguments: { ids: [id1] } }
	});
	assert.equal((del?.result as { structuredContent: { deleted: number } }).structuredContent.deleted, 1);

	// Dispatch-backed tools forward cleanly to Hub route actions (including hub_post).
	const dispatched: { path: string; fields: unknown }[] = [];
	const fakeDispatch = async (path: string, fields?: Record<string, unknown>) => {
		dispatched.push({ path, fields });
		return { ok: true, notice: 'Done.' };
	};
	const att = await handleMcpMessage(
		env,
		execViewer,
		{ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'set_meeting_attendance', arguments: { id: 12, statuses: { '2': 'present' } } } },
		fakeDispatch
	);
	assert.equal((att?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
	assert.deepEqual(dispatched[0], { path: '/meetings/12?/attendance', fields: { att_2: 'present' } });

	const custom = await handleMcpMessage(
		env,
		memberViewer,
		{ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'hub_post', arguments: { path: '/forms/club-needs?/submit', fields: { q1: 'More workshops' } } } },
		fakeDispatch
	);
	assert.equal((custom?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
	assert.deepEqual(dispatched[1], { path: '/forms/club-needs?/submit', fields: { q1: 'More workshops' } });

	// Checking in sends one of the two answers the route accepts: Here unless Partial is asked for.
	for (const [args, status] of [
		[{ id: 12 }, 'present'],
		[{ id: 12, status: 'late' }, 'late']
	] as const) {
		const checkIn = await handleMcpMessage(env, memberViewer, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'check_in_meeting', arguments: args } }, fakeDispatch);
		assert.equal((checkIn?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
		assert.deepEqual(dispatched.at(-1), { path: '/meetings/12?/checkIn', fields: { status } });
	}

	// Regular members cannot mutate meeting decisions or checklists via MCP.
	const denied = await handleMcpMessage(env, memberViewer, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'add_meeting_decision', arguments: { id: 12, question: 'Sneaky' } } }, fakeDispatch);
	assert.equal((denied?.result as { isError?: boolean } | undefined)?.isError, true);

	// Authorized editors (execs/leads/creators) can record questions, edit decisions, and manage checklist items.
	const call = (name: string, args: Record<string, unknown>) =>
		handleMcpMessage(env, execViewer, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: args } }, fakeDispatch);
	const added = await call('add_meeting_decision', { id: 12, question: 'First question' });
	assert.equal((added?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
	const edited = await call('edit_meeting_decision', { id: 12, decision_id: 1, summary: 'First answer' });
	assert.equal((edited?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
	const deleted = await call('edit_meeting_decision', { id: 12, decision_id: 1, op: 'delete' });
	assert.equal((deleted?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
	// With nothing to decide and nothing decided there is nothing to add.
	const empty = await call('add_meeting_decision', { id: 12 });
	assert.equal((empty?.result as { isError?: boolean } | undefined)?.isError ?? !!empty?.error, true);

	// Rewriting the agenda and adding one line to it are different calls; neither can stand in for the other.
	await call('save_meeting_agenda', { id: 12, body: '- First topic' });
	assert.deepEqual(dispatched.at(-1), { path: '/meetings/12/agenda', fields: { agenda: '- First topic' } });
	await call('add_meeting_agenda', { id: 12, title: 'Second topic', duration: 10 });
	assert.deepEqual(dispatched.at(-1), { path: '/meetings/12/agenda', fields: { title: 'Second topic', duration: 10 } });

	const chk = await call('manage_meeting_checklist', { id: 12, op: 'add', title: 'Item 1' });
	assert.equal((chk?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
	const chkEdit = await call('manage_meeting_checklist', { id: 12, op: 'edit', item_id: 1, title: 'Renamed item' });
	assert.equal((chkEdit?.result as { structuredContent: { ok: boolean } }).structuredContent.ok, true);
});
