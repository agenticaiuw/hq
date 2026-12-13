import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forall, makeSqliteD1 } from './_prop.ts';
import { canAssign, canCompleteTask, canEditMeeting, canManageTask, canSeeMeeting, canSeeTask, isExec } from '../src/lib/perm.ts';
import { canManageDecision, canSeeDecision, canVoteOnDecision } from '../src/lib/decisions.ts';
import { canSeeFile, createShareToken, verifyShareToken, type SharePayload } from '../src/lib/server/files.ts';
import { findMemberByDiscord, safeRedirect, signDoneLink, timingSafeEqualStr, verifyDoneLink } from '../src/lib/server/auth.ts';
import { MEETING_VISIBLE, TASK_VISIBLE, visible } from '../src/lib/server/db.ts';
import { canSeeEmbeddingRow } from '../src/lib/server/embeddings.ts';
import { isSafeBadgerUrl, isValidGithubRepo } from '../src/lib/server/integrations.ts';
import { availableTools, isSafeHubPath } from '../src/lib/server/mcp.ts';
import { canRead } from '../src/lib/server/knowledge.ts';
import type { Env, MeetingRow, TaskRow, Viewer } from '../src/lib/types.ts';

const mkViewer = (opts: Partial<Viewer> & { id: number }): Viewer => ({
	name: `User ${opts.id}`, email: `u${opts.id}@example.edu`, role: 'member', title: '', discord: '', active: 1,
	is_owner: 0, teamIds: new Set(), leadOf: new Set(), business: false, ...opts
});

test('P1.1 exec-entity non-leakage & permission implication lattice', async () => {
	const teamPool = [1, 2, 3, 4];
	await forall(
		'perm-lattice',
		{ runs: 300 },
		(rng) => {
			const role = rng.bool(0.25) ? 'exec' : 'member';
			const teamIds = new Set(rng.subset(teamPool, 0.5));
			const leadOf = new Set([...teamIds].filter(() => rng.bool(0.4)));
			const v = mkViewer({ id: rng.int(1, 5), role, is_owner: role === 'exec' && rng.bool(0.3) ? 1 : 0, business: rng.bool(0.3), teamIds, leadOf });
			const teamId = rng.bool(0.2) ? null : rng.pick(teamPool);
			const teamKind: 'exec' | 'project' | null = teamId === 1 ? 'exec' : teamId ? 'project' : null;
			const task = {
				id: 1, title: 'T', details: '', assignee_id: rng.int(1, 5), assigned_by: rng.int(1, 5), team_id: teamId,
				due_date: '2026-12-20', due_time: '', status: 'open', urgent: 0, reminders: '', repeat_days: 0,
				repeat_until: null, repeated: 0, completed_at: null, team_kind: teamKind
			} as unknown as TaskRow;
			const meeting = {
				id: 1, team_id: teamId ?? 2, kind: rng.bool(0.2) ? 'event' : 'meeting', title: 'M', date: '2026-12-20',
				time: '18:00', end_time: '19:00', location: 'Room', host_id: rng.int(1, 5), cohost_id: rng.bool(0.3) ? rng.int(1, 5) : null,
				all_leads: rng.bool(0.2) ? 1 : 0, created_by: rng.int(1, 5), team_kind: teamKind ?? 'project',
				teams_json: JSON.stringify(teamId ? [{ id: teamId, name: 'Team', kind: teamKind ?? 'project' }] : [])
			} as unknown as MeetingRow;
			const scope = rng.pick(['club', 'all_leads', 'exec', 'team'] as const);
			const decision = { scope, team_id: teamId, team_kind: teamKind };
			return { v, task, meeting, decision, teamId, teamKind };
		},
		({ v, task, meeting, decision, teamId, teamKind }) => {
			if (canManageTask(v, task)) assert.equal(canSeeTask(v, task), true);
			if (canEditMeeting(v, meeting)) assert.equal(canSeeMeeting(v, meeting, false), true);
			if (canVoteOnDecision(v, decision)) assert.equal(canSeeDecision(v, decision), true);
			if (isExec(v)) {
				assert.equal(canSeeTask(v, task), true);
				assert.equal(canManageTask(v, task), true);
				assert.equal(canCompleteTask(v, task), true);
				assert.equal(canSeeMeeting(v, meeting, false), true);
				assert.equal(canEditMeeting(v, meeting), true);
				assert.equal(canSeeDecision(v, decision), true);
				assert.equal(canVoteOnDecision(v, decision), true);
				assert.equal(canManageDecision(v, decision), true);
				assert.equal(canSeeFile(v, { team_id: teamId, team_kind: teamKind }), true);
				assert.equal(canRead(v, { audience: 'execs' }), true);
			} else {
				assert.equal(canSeeDecision(v, { scope: 'exec', team_id: null, team_kind: null }), false);
				assert.equal(canSeeDecision(v, { scope: 'team', team_id: 1, team_kind: 'exec' }), false);
				assert.equal(canSeeFile(v, { team_id: 1, team_kind: 'exec' }), false);
				assert.equal(canRead(v, { audience: 'execs' }), false);
				const toolNames = new Set(availableTools(v).map((t) => t.name));
				assert.equal(toolNames.has('sync_discord_roles'), false);
				assert.equal(toolNames.has('update_integrations_config'), false);
				if (!v.business) {
					assert.equal(toolNames.has('list_inbox'), false);
					assert.equal(toolNames.has('send_email'), false);
					assert.equal(toolNames.has('list_contacts'), false);
				}
				if (v.leadOf.size === 0) {
					assert.equal(canAssign(v), false);
					assert.equal(canSeeDecision(v, { scope: 'all_leads', team_id: null, team_kind: null }), false);
				}
			}
			// Embeddings fail-closed on team_id == null, unknown tiers, and hide exec rows from non-execs
			assert.equal(canSeeEmbeddingRow(v, { visibility: 'team', team_id: null }), isExec(v));
			assert.equal(canSeeEmbeddingRow(v, { visibility: 'exec', team_id: 1 }), isExec(v));
			assert.equal(canSeeEmbeddingRow(v, { visibility: 'lead', team_id: null }), isExec(v) || v.leadOf.size > 0);
			assert.equal(canSeeEmbeddingRow(v, { visibility: 'unknown', team_id: null }), isExec(v));
		}
	);
});

test('P1.2 JS-vs-SQL TASK_VISIBLE and MEETING_VISIBLE parity across random DB worlds', async () => {
	const SCHEMA = `
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, role TEXT, active INTEGER DEFAULT 1);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT, kind TEXT, archived INTEGER DEFAULT 0);
		CREATE TABLE team_members (team_id INTEGER, member_id INTEGER, is_lead INTEGER DEFAULT 0);
		CREATE TABLE tasks (id INTEGER PRIMARY KEY, assignee_id INTEGER, assigned_by INTEGER, team_id INTEGER, status TEXT DEFAULT 'open');
		CREATE TABLE meetings (id INTEGER PRIMARY KEY, team_id INTEGER, kind TEXT, host_id INTEGER, cohost_id INTEGER, all_leads INTEGER DEFAULT 0, created_by INTEGER);
		CREATE TABLE meeting_teams (meeting_id INTEGER, team_id INTEGER);
		CREATE TABLE meeting_invites (meeting_id INTEGER, member_id INTEGER);
		CREATE TABLE attendance (meeting_id INTEGER, member_id INTEGER, status TEXT);
		CREATE VIEW all_lead_attendees AS SELECT id AS member_id FROM members WHERE role = 'exec' UNION SELECT member_id FROM team_members WHERE is_lead = 1;
	`;
	await forall(
		'sql-js-visibility-parity',
		{ runs: 40 },
		(rng) => {
			const teams = [
				{ id: 1, kind: 'exec' as const, archived: 0 },
				{ id: 2, kind: 'project' as const, archived: 0 },
				{ id: 3, kind: 'project' as const, archived: 0 }
			];
			const members = [1, 2, 3, 4].map((id) => ({ id, role: id === 1 ? 'exec' : 'member' }));
			const memberships: Array<{ team_id: number; member_id: number; is_lead: number }> = [];
			for (const m of members) {
				for (const t of teams) {
					if (t.kind === 'exec' && m.role !== 'exec') continue;
					if (rng.bool(0.5)) memberships.push({ team_id: t.id, member_id: m.id, is_lead: rng.bool(0.35) ? 1 : 0 });
				}
			}
			const tasks = Array.from({ length: 6 }, (_, i) => ({
				id: i + 1, assignee_id: rng.int(1, 4), assigned_by: rng.int(1, 4), team_id: rng.bool(0.25) ? null : rng.pick([1, 2, 3])
			}));
			const meetings = Array.from({ length: 6 }, (_, i) => ({
				id: i + 1, team_id: rng.pick([1, 2, 3]), kind: rng.bool(0.25) ? 'event' : 'meeting',
				host_id: rng.int(1, 4), cohost_id: rng.bool(0.3) ? rng.int(1, 4) : null,
				all_leads: rng.bool(0.25) ? 1 : 0, created_by: rng.int(1, 4),
				invites: rng.subset([1, 2, 3, 4], 0.25)
			}));
			return { teams, members, memberships, tasks, meetings };
		},
		async ({ teams, members, memberships, tasks, meetings }) => {
			const { sql } = makeSqliteD1(SCHEMA);
			for (const t of teams) sql.prepare('INSERT INTO teams VALUES (?, ?, ?, ?)').run(t.id, `T${t.id}`, t.kind, t.archived);
			for (const m of members) sql.prepare('INSERT INTO members VALUES (?, ?, ?, 1)').run(m.id, `M${m.id}`, m.role);
			for (const x of memberships) sql.prepare('INSERT INTO team_members VALUES (?, ?, ?)').run(x.team_id, x.member_id, x.is_lead);
			for (const t of tasks) sql.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)').run(t.id, t.assignee_id, t.assigned_by, t.team_id, 'open');
			for (const mt of meetings) {
				sql.prepare('INSERT INTO meetings VALUES (?, ?, ?, ?, ?, ?, ?)').run(mt.id, mt.team_id, mt.kind, mt.host_id, mt.cohost_id, mt.all_leads, mt.created_by);
				sql.prepare('INSERT INTO meeting_teams VALUES (?, ?)').run(mt.id, mt.team_id);
				for (const inv of mt.invites) sql.prepare('INSERT INTO meeting_invites VALUES (?, ?)').run(mt.id, inv);
			}
			for (const mem of members) {
				const mine = memberships.filter((x) => x.member_id === mem.id);
				const v = mkViewer({
					id: mem.id, role: mem.role as 'exec' | 'member',
					teamIds: new Set(mine.map((x) => x.team_id)), leadOf: new Set(mine.filter((x) => x.is_lead).map((x) => x.team_id))
				});
				const tVis = visible(v, TASK_VISIBLE);
				const sqlTaskIds = new Set(
					(sql.prepare(`SELECT t.id FROM tasks t LEFT JOIN teams tm ON tm.id = t.team_id WHERE ${tVis}`).all(v.id) as Array<{ id: number }>).map((r) => r.id)
				);
				for (const t of tasks) {
					const row = { ...t, title: '', details: '', due_date: '', due_time: '', status: 'open' as const, urgent: 0, reminders: '', repeat_days: 0, repeat_until: null, repeated: 0, completed_at: null, team_kind: teams.find((x) => x.id === t.team_id)?.kind ?? null } as unknown as TaskRow;
					assert.equal(sqlTaskIds.has(t.id), canSeeTask(v, row), `task ${t.id} viewer ${v.id}`);
				}
				const mVis = visible(v, MEETING_VISIBLE);
				const sqlMeetingIds = new Set(
					(sql.prepare(`SELECT m.id FROM meetings m JOIN teams tm ON tm.id = m.team_id WHERE ${mVis}`).all(v.id) as Array<{ id: number }>).map((r) => r.id)
				);
				for (const mt of meetings) {
					const tKind = teams.find((x) => x.id === mt.team_id)!.kind;
					const listed = mt.invites.includes(v.id);
					const row = { ...mt, title: '', date: '', time: '', end_time: '', location: '', team_kind: tKind, teams_json: JSON.stringify([{ id: mt.team_id, name: `T${mt.team_id}`, kind: tKind }]) } as unknown as MeetingRow;
					assert.equal(sqlMeetingIds.has(mt.id), canSeeMeeting(v, row, listed), `meeting ${mt.id} viewer ${v.id}`);
				}
			}
		}
	);
});

test('P1.3 SSRF/redirect/repo guards, constant-time compare, signed tokens, and immutable Discord lookup', async () => {
	const env = { APP_SECRET: 'super-secret-key-for-testing-123456' } as Env;
	await forall(
		'security-guards-and-tokens',
		{ runs: 250 },
		(rng) => ({
			tid: rng.int(1, 50000),
			mid: rng.int(1, 5000),
			badPath: rng.pick(['//evil.com', '/\\evil.com', 'https://evil.com/x', '/api/..\\x', '/tasks\r\nX: 1', 'tasks', '/a/..']),
			goodPath: `/teams/${rng.int(1, 99)}?tab=tasks`,
			badUrl: rng.pick(['http://badger.workers.dev', 'https://user:pass@badger.workers.dev', 'https://169.254.169.254', 'https://evil.com', 'https://badger.workers.dev:8443']),
			goodUrl: `https://badger-${rng.int(1, 9)}.agenticaiuw.com`,
			badRepo: rng.pick(['../etc/passwd', 'org/repo/extra', 'org/..', 'bad repo', '']),
			goodRepo: `agenticaiuw/repo-${rng.int(1, 99)}`,
			strA: rng.str('abcdef012345', 4, 24),
			strB: rng.str('abcdef012345', 4, 24)
		}),
		async ({ tid, mid, badPath, goodPath, badUrl, goodUrl, badRepo, goodRepo, strA, strB }) => {
			assert.equal(isSafeHubPath(badPath, 'https://hub.agenticaiuw.com'), false);
			assert.equal(isSafeHubPath(goodPath, 'https://hub.agenticaiuw.com'), true);
			const redir = safeRedirect(badPath, '/home');
			assert.equal(redir.startsWith('/') && !redir.startsWith('//') && !redir.startsWith('/\\'), true);
			assert.equal(safeRedirect(goodPath), goodPath);
			assert.equal(isSafeBadgerUrl(badUrl), false);
			assert.equal(isSafeBadgerUrl(goodUrl), true);
			assert.equal(isValidGithubRepo(badRepo), false);
			assert.equal(isValidGithubRepo(goodRepo), true);
			assert.equal(timingSafeEqualStr(strA, strB), strA === strB);
			// Done link round-trip & tamper rejection
			const doneTok = await signDoneLink(env, tid, mid);
			const verified = await verifyDoneLink(env, doneTok);
			assert.deepEqual(verified, { taskId: tid, memberId: mid });
			const tampered = doneTok.slice(0, -1) + (doneTok.endsWith('a') ? 'b' : 'a');
			assert.equal(await verifyDoneLink(env, tampered), null);
			assert.equal(await verifyDoneLink({ APP_SECRET: 'other-secret' } as Env, doneTok), null);
			// Share token round-trip & tamper rejection
			const payload: SharePayload = { kind: 'meeting', id: tid };
			const shareTok = await createShareToken(env.APP_SECRET, payload);
			assert.deepEqual(await verifyShareToken(env.APP_SECRET, shareTok), payload);
			assert.equal(await verifyShareToken(env.APP_SECRET, shareTok + 'x'), null);
			assert.equal(await verifyShareToken('wrong', shareTok), null);
		}
	);
	// Inactive member never matches; verified 18-digit Discord ID & normalized username match
	const { db } = makeSqliteD1(`
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, email TEXT, role TEXT, title TEXT, discord TEXT, active INTEGER);
		INSERT INTO members VALUES (1, 'Active Alice', 'a@e.edu', 'member', '', 'alice_u', 1);
		INSERT INTO members VALUES (2, 'Inactive Bob', 'b@e.edu', 'exec', '', '222222222222222222', 0);
		INSERT INTO members VALUES (3, 'Snowflake Carol', 'c@e.edu', 'member', '', '333333333333333333', 1);
	`);
	assert.equal((await findMemberByDiscord(db, { id: '222222222222222222', username: 'bob_u' })), null);
	assert.equal((await findMemberByDiscord(db, { id: '999999999999999999', username: '@ALICE_U#0001' }))?.id, 1);
	assert.equal((await findMemberByDiscord(db, { id: '333333333333333333', username: 'spoofed' }))?.id, 3);
});
