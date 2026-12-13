import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
	ingestDiscordSync,
	isMirrorableTextFile,
	listDiscordChannels,
	listDiscordMessages,
	listGithubCommits,
	listGithubFiles,
	listGithubRepos,
	readGithubFile,
	syncGithubOrg
} from '../src/lib/server/archive.ts';
import {
	addComment,
	buildDiscordRolePlan,
	createAnnouncement,
	deleteAnnouncement,
	deleteComment,
	formatDiscordAnnouncement,
	getAnnouncement,
	handleGithubWebhook,
	isDiscordWebhookUrl,
	listAnnouncements,
	listComments,
	listGithubItems,
	loadIntegrationsConfig,
	maskWebhookUrl,
	memberGithubItems,
	mirrorAnnouncementToDiscord,
	saveIntegrationsConfig,
	syncDiscordRoles,
	syncGithubRepos,
	taskGithubItems,
	teamGithubItems,
	updateAnnouncement,
	verifyGithubSignature
} from '../src/lib/server/integrations.ts';
import { handleMcpMessage } from '../src/lib/server/mcp.ts';
import type { Env, Viewer } from '../src/lib/types.ts';

const originalFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = originalFetch;
});

function makeViewer(opts: Partial<Viewer> & { id: number; name: string }): Viewer {
	return {
		email: `${opts.name.toLowerCase()}@wisc.edu`,
		role: opts.role ?? 'member',
		title: opts.title ?? '',
		discord: opts.discord ?? '',
		github: opts.github ?? '',
		active: 1,
		is_owner: opts.is_owner ?? 0,
		teamIds: opts.teamIds ?? new Set<number>(),
		leadOf: opts.leadOf ?? new Set<number>(),
		business: false,
		...opts
	};
}

function setupDb() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'member', title TEXT NOT NULL DEFAULT '', discord TEXT NOT NULL DEFAULT '', github TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1, is_owner INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'project', archived INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE team_members (team_id INTEGER NOT NULL, member_id INTEGER NOT NULL, is_lead INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', PRIMARY KEY (team_id, member_id));
		CREATE TABLE kb_pages (id INTEGER PRIMARY KEY, slug TEXT NOT NULL, title TEXT NOT NULL, audience TEXT NOT NULL DEFAULT 'members', team_id INTEGER, removed_at TEXT NOT NULL DEFAULT '');
		INSERT INTO members (id, name, email, role, discord, github, active, is_owner) VALUES
			(1, 'Evan', 'evan@wisc.edu', 'exec', 'evan_d', 'leaddev1', 1, 1),
			(2, 'Sam', 'sam@wisc.edu', 'member', 'sam_d', 'samdev', 1, 0),
			(3, 'Alex', 'alex@wisc.edu', 'member', 'alex_d', 'alexdev', 1, 0),
			(4, 'Former', 'former@wisc.edu', 'member', 'former_d', '', 0, 0);
		INSERT INTO teams (id, name, kind) VALUES (1, 'Exec Board', 'exec'), (2, 'Hardware', 'project'), (3, 'Automation', 'project');
		INSERT INTO team_members (team_id, member_id, is_lead) VALUES (1, 1, 0), (2, 1, 0), (3, 2, 1), (3, 3, 0);
		INSERT INTO kb_pages (id, slug, title, audience) VALUES (10, 'handbook-doc', 'Club Handbook', 'members');
	`);
	sql.exec(readFileSync('migrations/0094_integrations_comments_announcements.sql', 'utf8'));
	sql.exec(readFileSync('migrations/0095_discord_archive_and_github_code.sql', 'utf8'));
	const db = {
		prepare(query: string) {
			let args: unknown[] = [];
			const stmt = {
				bind(...v: unknown[]) {
					args = v;
					return stmt;
				},
				async first<T>() {
					return (sql.prepare(query).get(...(args as never[])) as T | undefined) ?? null;
				},
				async all<T>() {
					return { results: sql.prepare(query).all(...(args as never[])) as T[] };
				},
				async run() {
					const info = sql.prepare(query).run(...(args as never[]));
					return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
				}
			};
			return stmt;
		},
		async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
			const res = [];
			for (const s of stmts) res.push(await s.run());
			return res;
		}
	} as unknown as D1Database;
	const r2 = new Map<string, string>();
	const env = {
		DB: db,
		FILES: {
			async put(key: string, val: string) { r2.set(key, String(val)); },
			async get(key: string) {
				const v = r2.get(key);
				return v === undefined ? null : { async text() { return v; } };
			}
		},
		APP_URL: 'https://hub.agenticaiuw.com',
		MAIL_FROM: 'team@agenticaiuw.com',
		MAIL_FROM_NAME: 'Agentic AI UW',
		ADMIN_EMAILS: 'evan@wisc.edu',
		TIMEZONE: 'America/Chicago',
		APP_SECRET: 'test-secret',
		BADGER_TOKEN: 'shared-badger-secret',
		BADGER_URL: 'https://badger.example.workers.dev',
		GITHUB_WEBHOOK_SECRET: 'gh-secret'
	} as unknown as Env;
	return { db, env };
}

test('Discord webhook validation, masking, and formatting', () => {
	const hook = 'https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrSt';
	assert.equal(isDiscordWebhookUrl(hook), true);
	assert.equal(isDiscordWebhookUrl('https://evil.example.com/webhooks/1/2'), false);
	assert.equal(maskWebhookUrl(hook), '…/webhooks/123456789012345678/AbCd••••');

	const formatted = formatDiscordAnnouncement({ id: 7, title: 'Sunday Update', body: 'Ship Hive v1', team_name: null, author_name: 'Evan' }, 'https://hub.agenticaiuw.com');
	assert.match(formatted, /\*\*Sunday Update\*\*/);
	assert.match(formatted, /https:\/\/hub\.agenticaiuw\.com\/announcements\/7/);
});

test('Discord role sync plan maps exec, lead, team roles, and clears inactive members', async () => {
	const { db, env } = setupDb();
	const cfg = await saveIntegrationsConfig(db, {
		badger_url: '',
		discord_exec_role: 'Exec',
		discord_lead_role: 'Lead',
		discord_member_role: 'Member',
		team_roles: { '3': 'Automation Team' },
		discord_announcements_webhook: '',
		team_webhooks: {},
		github_org: 'agenticaiuw',
		github_repos: ['agenticaiuw/hive']
	});
	const plan = await buildDiscordRolePlan(db, cfg);
	assert.deepEqual(plan.managedRoles, ['Exec', 'Lead', 'Member', 'Automation Team', 'Hardware']);

	const byHandle = new Map(plan.members.map((m) => [m.discord, m.roles]));
	assert.deepEqual(byHandle.get('evan_d'), ['Member', 'Exec', 'Hardware']);
	assert.deepEqual(byHandle.get('sam_d'), ['Member', 'Lead', 'Automation Team']);
	assert.deepEqual(byHandle.get('alex_d'), ['Member', 'Automation Team']);
	assert.deepEqual(byHandle.get('former_d'), []);

	let sentAuth = '';
	let sentMembers = 0;
	globalThis.fetch = (async (_url, init) => {
		sentAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
		const parsed = JSON.parse(String(init?.body ?? '{}')) as { members?: unknown[] };
		sentMembers = parsed.members?.length ?? 0;
		return Response.json({ ok: true, matched: 4, unmatched: [], added: 3, removed: 1, unchanged: 1, missingRoles: [], errors: [] });
	}) as typeof fetch;

	const res = await syncDiscordRoles(env);
	assert.equal(res.ok, true);
	assert.equal(sentAuth, 'Bearer shared-badger-secret');
	assert.equal(sentMembers, 4);
});

test('Announcements enforce permissions, persist in D1, and mirror to Discord webhook', async () => {
	const { db, env } = setupDb();
	const exec = makeViewer({ id: 1, name: 'Evan', role: 'exec', is_owner: 1, teamIds: new Set([1, 2]) });
	const lead = makeViewer({ id: 2, name: 'Nakul', role: 'member', teamIds: new Set([3]), leadOf: new Set([3]) });
	const member = makeViewer({ id: 3, name: 'Alex', role: 'member', teamIds: new Set([3]) });

	await assert.rejects(() => createAnnouncement(env, member, { title: 'Nope', body: 'Blocked' }), /permission/);
	await assert.rejects(() => createAnnouncement(env, lead, { title: 'Club wide', body: 'Blocked', teamId: null }), /permission/);

	const clubHook = 'https://discord.com/api/webhooks/111111111111111111/TokenSecret12345';
	const teamHook = 'https://discord.com/api/webhooks/222222222222222222/TeamTokenSecret9';
	const cfg = await loadIntegrationsConfig(db);
	await saveIntegrationsConfig(db, { ...cfg, discord_announcements_webhook: clubHook, team_webhooks: { '3': teamHook } });

	const postedUrls: string[] = [];
	globalThis.fetch = (async (url) => {
		postedUrls.push(String(url));
		return new Response(null, { status: 204 });
	}) as typeof fetch;

	const clubAnn = await createAnnouncement(env, exec, { title: 'Sunday Club Update', body: 'All-lead notes ready', pinned: true, postToDiscord: true });
	assert.equal(clubAnn.discordOk, true);
	assert.equal(postedUrls[0], clubHook);

	const teamAnn = await createAnnouncement(env, lead, { title: 'Automation Sprint', body: 'Pick up starter PRs', teamId: 3, postToDiscord: false });
	const mirrored = await mirrorAnnouncementToDiscord(env, lead, teamAnn.id);
	assert.equal(mirrored.ok, true);
	assert.equal(postedUrls[1], teamHook);

	const list = await listAnnouncements(db, member);
	assert.equal(list.length, 2);
	assert.equal(list[0].id, clubAnn.id); // pinned first
	assert.ok(list[0].discord_posted_at);

	await updateAnnouncement(db, lead, teamAnn.id, { title: 'Automation Sprint v2' });
	const updated = await getAnnouncement(db, member, teamAnn.id);
	assert.equal(updated?.title, 'Automation Sprint v2');

	await assert.rejects(() => deleteAnnouncement(db, member, teamAnn.id), /permission/);
	await deleteAnnouncement(db, lead, teamAnn.id);
	assert.equal(await getAnnouncement(db, member, teamAnn.id), null);
});

test('Scoped comments support CRUD and author/exec delete checks', async () => {
	const { db } = setupDb();
	const exec = makeViewer({ id: 1, name: 'Evan', role: 'exec' });
	const sam = makeViewer({ id: 2, name: 'Sam', role: 'member' });
	const alex = makeViewer({ id: 3, name: 'Alex', role: 'member' });

	const c1 = await addComment(db, sam, 'kb', 10, 'Let us split this section into tabs.');
	const c2 = await addComment(db, alex, 'kb', 10, 'Agreed, linking [Tasks](/tasks).');
	const rows = await listComments(db, 'kb', 10);
	assert.equal(rows.length, 2);
	assert.equal(rows[0].member_name, 'Sam');

	await assert.rejects(() => deleteComment(db, alex, c1), /own comments/);
	assert.equal(await deleteComment(db, exec, c1), true);
	assert.equal(await deleteComment(db, alex, c2), true);
	assert.equal((await listComments(db, 'kb', 10)).length, 0);
});

test('GitHub pull sync + HMAC webhook upsert items and match members, teams, and tasks', async () => {
	const { db, env } = setupDb();
	globalThis.fetch = (async (url) => {
		if (String(url).includes('agenticaiuw/hive')) {
			return Response.json([
				{
					number: 42,
					title: 'Add browser sandbox isolation',
					state: 'closed',
					draft: false,
					html_url: 'https://github.com/agenticaiuw/hive/pull/42',
					body: 'Implements /tasks/99 cleanly',
					updated_at: '2026-12-11T18:00:00Z',
					user: { login: 'samdev' },
					labels: [{ name: 'automation' }],
					pull_request: { merged_at: '2026-12-11T17:55:00Z' }
				}
			]);
		}
		return Response.json([]);
	}) as typeof fetch;

	const syncRes = await syncGithubRepos(env, { force: true });
	assert.equal(syncRes.ok, true);
	assert.equal(syncRes.synced, 1);

	const memberPrs = await memberGithubItems(db, 2, 'samdev');
	assert.equal(memberPrs.length, 1);
	assert.equal(memberPrs[0].state, 'merged');

	const teamPrs = await teamGithubItems(db, 3);
	assert.equal(teamPrs.length, 1);
	assert.equal(teamPrs[0].number, 42);

	const linkedToTask = await taskGithubItems(db, { taskId: 99, text: 'Track progress' });
	assert.equal(linkedToTask.length, 1);
	assert.equal(linkedToTask[0].number, 42);

	// Webhook HMAC-SHA256 verification
	const payload = JSON.stringify({
		repository: { full_name: 'agenticaiuw/hq' },
		issue: {
			number: 7,
			title: 'Fix mobile spacing',
			state: 'open',
			html_url: 'https://github.com/agenticaiuw/hq/issues/7',
			body: 'See https://hub.agenticaiuw.com/board-tasks/abc123',
			updated_at: '2026-12-11T19:00:00Z',
			user: { login: 'leaddev1' },
			labels: []
		}
	});
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('gh-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sigBuf = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
	const sig = 'sha256=' + [...sigBuf].map((b) => b.toString(16).padStart(2, '0')).join('');
	assert.equal(await verifyGithubSignature('gh-secret', payload, sig), true);
	assert.equal(await verifyGithubSignature('gh-secret', payload, 'sha256=' + '0'.repeat(64)), false);

	const badRes = await handleGithubWebhook(env, new Request('https://hub.agenticaiuw.com/api/github/webhook', {
		method: 'POST',
		headers: { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': 'sha256=' + '0'.repeat(64) },
		body: payload
	}));
	assert.equal(badRes.status, 401);

	const okRes = await handleGithubWebhook(env, new Request('https://hub.agenticaiuw.com/api/github/webhook', {
		method: 'POST',
		headers: { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': sig },
		body: payload
	}));
	assert.equal(okRes.status, 200);
	const allItems = await listGithubItems(db);
	assert.equal(allItems.length, 2);
});

test('MCP exposes announcements, comments, github, and exec-gated integration tools', async () => {
	const { env } = setupDb();
	const exec = makeViewer({ id: 1, name: 'Evan', role: 'exec', is_owner: 1 });
	const member = makeViewer({ id: 3, name: 'Alex', role: 'member' });

	const execList = await handleMcpMessage(env, exec, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
	const execToolNames = new Set(((execList?.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name));
	for (const expected of ['list_announcements', 'create_announcement', 'add_comment', 'list_comments', 'list_github_items', 'sync_github', 'sync_discord_roles', 'get_integrations_config']) {
		assert.equal(execToolNames.has(expected), true, `missing exec MCP tool ${expected}`);
	}

	const memberList = await handleMcpMessage(env, member, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
	const memberToolNames = new Set(((memberList?.result as { tools: { name: string }[] }).tools ?? []).map((t) => t.name));
	assert.equal(memberToolNames.has('list_announcements'), true);
	assert.equal(memberToolNames.has('add_comment'), true);
	assert.equal(memberToolNames.has('sync_discord_roles'), false);

	const created = await handleMcpMessage(env, exec, {
		jsonrpc: '2.0',
		id: 3,
		method: 'tools/call',
		params: { name: 'create_announcement', arguments: { title: 'MCP Post', body: 'Hello from MCP' } }
	});
	const annId = ((created?.result as { structuredContent?: { id?: number } }).structuredContent?.id) ?? 0;
	assert.ok(annId > 0);

	const addedComment = await handleMcpMessage(env, member, {
		jsonrpc: '2.0',
		id: 4,
		method: 'tools/call',
		params: { name: 'add_comment', arguments: { entity_type: 'announcement', entity_id: String(annId), body: 'Looks great!' } }
	});
	assert.equal((addedComment?.result as { isError?: boolean }).isError, undefined);
});

test('Discord archive ingestion enforces channel privacy and handles live edits and deletes', async () => {
	const { db } = setupDb();
	const exec = makeViewer({ id: 1, name: 'Evan', role: 'exec' });
	const member = makeViewer({ id: 3, name: 'Alex', role: 'member' });

	const ingested = await ingestDiscordSync(db, {
		channels: [
			{ id: 'c1', name: 'general', type: 0, category_name: 'Club', position: 1, is_private: false },
			{ id: 'c2', name: 'exec-board', type: 0, category_name: 'Leadership', position: 2, is_private: true }
		],
		messages: [
			{ id: '100', channel_id: 'c1', author_id: 'u1', author_name: 'Evan', author_username: 'evan_d', content: 'Welcome to general!', created_at: '2026-12-11T10:00:00Z' },
			{ id: '101', channel_id: 'c2', author_id: 'u1', author_name: 'Evan', author_username: 'evan_d', content: 'Secret exec budget note', created_at: '2026-12-11T10:05:00Z' }
		]
	});
	assert.equal(ingested.channels, 2);
	assert.equal(ingested.messages, 2);

	assert.equal((await listDiscordChannels(db, exec)).length, 2);
	assert.equal((await listDiscordChannels(db, member)).length, 1);

	const memberMsgs = await listDiscordMessages(db, member, { q: 'budget' });
	assert.equal(memberMsgs.length, 0); // private channel hidden from regular member!
	const execMsgs = await listDiscordMessages(db, exec, { q: 'budget' });
	assert.equal(execMsgs.length, 1);
	assert.equal(execMsgs[0].member_id, 1);

	// Live edit + delete
	await ingestDiscordSync(db, {
		messages: [{ id: '100', channel_id: 'c1', author_id: 'u1', author_name: 'Evan', author_username: 'evan_d', content: 'Welcome to general (edited)!', edited_at: '2026-12-11T10:10:00Z' }],
		deletes: ['101']
	});
	const afterGeneral = await listDiscordMessages(db, member, { channelId: 'c1' });
	assert.equal(afterGeneral[0].content, 'Welcome to general (edited)!');
	assert.equal((await listDiscordMessages(db, exec, { channelId: 'c2' })).length, 0);
});

test('GitHub org mirror syncs repos, commits, READMEs, and R2 source files', async () => {
	const { db, env } = setupDb();
	assert.equal(isMirrorableTextFile('src/index.ts', 1200), true);
	assert.equal(isMirrorableTextFile('node_modules/pkg/index.js', 500), false);
	assert.equal(isMirrorableTextFile('logo.png', 5000), false);

	globalThis.fetch = (async (url) => {
		const u = String(url);
		if (u.includes('/orgs/agenticaiuw/repos')) {
			return Response.json([
				{ full_name: 'agenticaiuw/hive', name: 'hive', description: 'Personal AI OS', default_branch: 'main', language: 'TypeScript', html_url: 'https://github.com/agenticaiuw/hive', private: false, archived: false, stargazers_count: 12, open_issues_count: 2, pushed_at: '2026-12-11T20:00:00Z' }
			]);
		}
		if (u.includes('/repos/agenticaiuw/hive/commits')) {
			return Response.json([
				{ sha: 'abc123456789', html_url: 'https://github.com/agenticaiuw/hive/commit/abc123456789', commit: { message: 'Ship agent bridge', author: { name: 'Evan', date: '2026-12-11T20:00:00Z' } }, author: { login: 'leaddev1' } }
			]);
		}
		if (u.includes('/repos/agenticaiuw/hive/readme')) {
			return new Response('# Hive\n\nRuns on your Mac or PC.');
		}
		if (u.includes('/repos/agenticaiuw/hive/issues')) {
			return Response.json([]);
		}
		if (u.includes('/repos/agenticaiuw/hive/git/trees/')) {
			return Response.json({
				tree: [
					{ path: 'README.md', type: 'blob', sha: 'sha-readme', size: 28 },
					{ path: 'src/main.ts', type: 'blob', sha: 'sha-main', size: 42 },
					{ path: 'assets/logo.png', type: 'blob', sha: 'sha-png', size: 4000 }
				]
			});
		}
		if (u.includes('raw.githubusercontent.com/agenticaiuw/hive/main/src/main.ts')) {
			return new Response('export const boot = () => "hive ready";\n');
		}
		if (u.includes('raw.githubusercontent.com/agenticaiuw/hive/main/README.md')) {
			return new Response('# Hive\n\nRuns on your Mac or PC.');
		}
		return new Response('not found', { status: 404 });
	}) as typeof fetch;

	const res = await syncGithubOrg(env, { force: true, org: 'agenticaiuw' });
	assert.equal(res.ok, true);
	assert.equal(res.repos, 1);
	assert.equal(res.commits, 1);
	assert.equal(res.filesCached, 2);

	const repos = await listGithubRepos(db);
	assert.equal(repos.length, 1);
	assert.match(repos[0].readme, /Runs on your Mac or PC/);

	const commits = await listGithubCommits(db, { repo: 'agenticaiuw/hive' });
	assert.equal(commits.length, 1);
	assert.equal(commits[0].member_id, 1);

	const files = await listGithubFiles(db, 'agenticaiuw/hive');
	assert.equal(files.length, 3);
	const opened = await readGithubFile(env, 'agenticaiuw/hive', 'src/main.ts');
	assert.match(opened?.content ?? '', /hive ready/);
});
