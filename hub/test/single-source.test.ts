import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { loadViewer, teams as loadTeams } from '../src/lib/server/db.ts';
import { applyEmailBranding, loginEmail } from '../src/lib/server/emails.ts';
import { formatTeamStructureMarkdown, knowledgeText, socialCalendarSlug } from '../src/lib/server/knowledge.ts';
import { businessTeamId } from '../src/lib/server/outreach.ts';
import { hubTeams, saveSection, sectionData, withHubTeams } from '../src/lib/server/site.ts';
import { clubBranding, discordInviteCode, siteFeed, syncCommunityStats } from '../src/lib/server/website.ts';
import type { Member } from '../src/lib/types.ts';

function setupDb() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL
		);
		CREATE TABLE members (
			id INTEGER PRIMARY KEY,
			email TEXT NOT NULL,
			name TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'member',
			title TEXT NOT NULL DEFAULT '',
			major TEXT,
			discord TEXT NOT NULL DEFAULT '',
			github TEXT NOT NULL DEFAULT '',
			active INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE teams (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'project',
			description TEXT NOT NULL DEFAULT '',
			archived INTEGER NOT NULL DEFAULT 0,
			discord_url TEXT NOT NULL DEFAULT '',
			github_url TEXT NOT NULL DEFAULT '',
			cal_url TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE team_members (
			team_id INTEGER NOT NULL,
			member_id INTEGER NOT NULL,
			is_lead INTEGER NOT NULL DEFAULT 0,
			title TEXT NOT NULL DEFAULT '',
			can_manage_page INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (team_id, member_id)
		);
		CREATE TABLE site_content_versions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			section TEXT NOT NULL,
			data TEXT NOT NULL,
			edited_by INTEGER,
			edited_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
			note TEXT NOT NULL DEFAULT '',
			restored_from INTEGER
		);
		CREATE TABLE social_posts (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			platform TEXT NOT NULL,
			post_date TEXT NOT NULL,
			post_time TEXT NOT NULL DEFAULT '',
			body TEXT NOT NULL,
			owner_id INTEGER,
			status TEXT NOT NULL DEFAULT 'planned',
			link TEXT NOT NULL DEFAULT '',
			created_by INTEGER,
			created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
			updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
		);
	`);
	sql.exec(readFileSync(new URL('../migrations/0038_knowledge.sql', import.meta.url), 'utf8'));
	sql.exec(readFileSync(new URL('../migrations/0042_unified_knowledge.sql', import.meta.url), 'utf8'));

	// Seed members, teams, team pages, and sample stale data to verify migration 0059.
	sql.exec(`
		INSERT INTO members (id, email, name, role, title, active) VALUES
			(1, 'evan@wisc.edu', 'Evan Liu', 'exec', '', 1),
			(2, 'zahra@wisc.edu', 'Zahra Moosani', 'exec', 'Existing Title', 1),
			(3, 'alice@wisc.edu', 'Alice Builder', 'member', '', 1),
			(4, 'bob@wisc.edu', 'Bob Builder', 'member', '', 1),
			(5, 'inactive@wisc.edu', 'Old Member', 'member', '', 0);
		INSERT INTO teams (id, name, kind, description) VALUES
			(1, 'Exec Board', 'exec', 'Legacy exec description'),
			(2, 'Hardware', 'project', 'Legacy hardware desc'),
			(7, 'Product Design', 'project', 'Legacy design desc'),
			(8, 'Business', 'project', 'Legacy business desc');
		INSERT INTO team_members (team_id, member_id, is_lead) VALUES
			(1, 1, 0),
			(2, 1, 0),
			(2, 3, 1),
			(7, 3, 0),
			(7, 4, 0),
			(8, 2, 0),
			(8, 5, 0);
		INSERT INTO kb_pages (slug, title, area, team_id, audience, sort) VALUES
			('exec-board', 'Exec Board', 'Teams', 1, 'execs', 100),
			('business', 'Business', 'Teams', 8, 'members', 110),
			('design-product', 'Product Design', 'Teams', 7, 'members', 120),
			('hardware', 'Hardware', 'Teams', 2, 'members', 130);
	`);

	sql.exec(readFileSync(new URL('../migrations/0059_single_source_cleanup.sql', import.meta.url), 'utf8'));

	const db = {
		prepare: (q: string) => {
			let params: unknown[] = [];
			const stmt = {
				bind: (...p: unknown[]) => ((params = p), stmt),
				all: async () => ({ results: sql.prepare(q).all(...(params as never[])) }),
				first: async (col?: string) => {
					const row = sql.prepare(q).get(...(params as never[])) as Record<string, unknown> | undefined;
					return row ? (col ? row[col] ?? null : row) : null;
				},
				run: async () => ({ meta: { last_row_id: Number(sql.prepare(q).run(...(params as never[])).lastInsertRowid) } })
			};
			return stmt;
		},
		batch: async (stmts: { run: () => Promise<unknown> }[]) => {
			const out = [];
			for (const s of stmts) out.push(await s.run());
			return out;
		}
	};
	return { sql, db: db as unknown as D1Database };
}

test('migration 0059 sets flags, backfills board titles, syncs product-design slug, clears legacy descriptions, and removes faq page title', async () => {
	const { sql, db } = setupDb();

	// 1. Business flag survives renaming the team.
	assert.equal(await businessTeamId(db), 8);
	sql.prepare("UPDATE teams SET name = 'Growth & Ops' WHERE id = 8").run();
	assert.equal(await businessTeamId(db), 8);
	const member = sql.prepare('SELECT * FROM members WHERE id = 3').get() as unknown as Member;
	sql.prepare('INSERT INTO team_members (team_id, member_id) VALUES (8, 3)').run();
	const viewer = await loadViewer(db, member);
	assert.equal(viewer.business, true);

	// 2. Social calendar flag survives renaming the KB page slug, and social_posts triggers still work.
	assert.equal(await socialCalendarSlug(db), 'outreach-and-communications');
	sql.prepare("UPDATE kb_pages SET slug = 'comms-and-media' WHERE has_social_calendar = 1").run();
	assert.equal(await socialCalendarSlug(db), 'comms-and-media');
	sql.prepare("INSERT INTO social_posts (platform, post_date, body, created_by) VALUES ('X', '2026-12-01', 'Hello!', 1)").run();
	const posts = sql.prepare('SELECT body FROM social_posts').all() as { body: string }[];
	assert.deepEqual(posts.map((p) => p.body), ['Hello!']);

	// 3. Board titles backfilled only where empty.
	const evan = sql.prepare('SELECT title FROM members WHERE id = 1').get() as { title: string };
	const zahra = sql.prepare('SELECT title FROM members WHERE id = 2').get() as { title: string };
	assert.equal(evan.title, 'Founder and President');
	assert.equal(zahra.title, 'Existing Title');

	// 4. Product Design slug updated from design-product -> product-design.
	const designPage = sql.prepare('SELECT slug FROM kb_pages WHERE team_id = 7').get() as { slug: string };
	assert.equal(designPage.slug, 'product-design');

	// 5. Legacy teams.description cleared.
	const descs = sql.prepare("SELECT count(*) AS n FROM teams WHERE description != ''").get() as { n: number };
	assert.equal(descs.n, 0);

	// 6. Retired faq key removed from latest pages section.
	const { data: pages } = await sectionData(db, 'pages');
	assert.equal('faq' in pages, false);
	assert.ok('home' in pages);
});

test('siteFeed uses live project team member count, KB team order, and saveSection syncs board titles', async () => {
	const { sql, db } = setupDb();

	// Distinct active members on active project teams: 1 (Evan), 2 (Zahra), 3 (Alice, on 2 teams), 4 (Bob) => 4 (inactive #5 excluded).
	const feed = await siteFeed(db);
	const statsItems = feed.sections.stats.items as { key: string; n: number }[];
	const teamStat = statsItems.find((i) => i.key === 'team');
	assert.equal(teamStat?.n, 4);

	// Teams follow kb_pages.sort order everywhere: Business (110), Product Design (120), Hardware (130).
	const listed = await loadTeams(db);
	assert.deepEqual(
		listed.filter((t) => t.kind === 'project').map((t) => t.name),
		['Business', 'Product Design', 'Hardware']
	);
	const hub = await hubTeams(db);
	assert.deepEqual(
		hub.map((t) => t.name),
		['Business', 'Product Design', 'Hardware']
	);
	const resolved = withHubTeams(feed.sections.teams, hub);
	assert.deepEqual(
		(resolved.items as { short: string }[]).map((t) => t.short),
		['Business', 'Product Design', 'Hardware']
	);

	// Saving the board block syncs members.title in D1.
	await saveSection(
		db,
		'board',
		{
			heading: 'Board',
			members: [
				{ member: 1, title: 'President', linkedin: 'https://linkedin.com/in/evan', officeHours: 'https://cal.com/evan', photo: '', blurb: '' },
				{ member: 2, title: 'VP Finance', linkedin: 'https://linkedin.com/in/zahra', officeHours: 'https://cal.com/zahra', photo: '', blurb: '' }
			]
		},
		1,
		'Update titles'
	);
	const titles = (sql.prepare('SELECT id, title FROM members WHERE id IN (1, 2) ORDER BY id').all() as { id: number; title: string }[]).map((r) => ({
		id: r.id,
		title: r.title
	}));
	assert.deepEqual(titles, [
		{ id: 1, title: 'President' },
		{ id: 2, title: 'VP Finance' }
	]);
});

test('clubBranding and applyEmailBranding drive email name and social links from KB', async () => {
	const { db } = setupDb();

	// Default loginEmail already uses the updated Discord invite link.
	const raw = loginEmail('Evan', '123456', 'https://hub.agenticaiuw.com');
	assert.ok(raw.html.includes('https://discord.gg/qguxP6h8Nm'));
	assert.ok(!raw.html.includes('qQwy2K4vW'));

	// Update club and links in KB and confirm clubBranding + applyEmailBranding pick them up.
	await saveSection(
		db,
		'club',
		{
			name: 'Badger Agents',
			shortName: 'Badger Agents',
			university: 'UW–Madison',
			founded: 2026,
			motto: 'Build',
			subMotto: 'Builders'
		},
		1,
		'Rename club'
	);
	await saveSection(
		db,
		'links',
		{
			social: [
				{ name: 'Discord', href: 'https://discord.gg/new-invite' },
				{ name: 'GitHub', href: 'https://github.com/badger-agents' }
			],
			contactHeading: 'Contact',
			contactLede: 'Email us.',
			email: 'team@agenticaiuw.com',
			newsletterHeading: 'News',
			newsletterPlaceholder: 'Email',
			newsletterButton: 'Join',
			newsletterDone: 'Done',
			newsletterError: 'Err',
			hubLabel: 'Hub',
			hubHref: 'https://hub.agenticaiuw.com/',
			hubBlurb: 'Hub'
		},
		1,
		'Update links'
	);

	const branding = await clubBranding(db);
	assert.equal(branding.name, 'Badger Agents');
	assert.equal(branding.university, 'UW–Madison');
	assert.deepEqual(branding.social, [
		['Discord', 'https://discord.gg/new-invite'],
		['GitHub', 'https://github.com/badger-agents']
	]);

	const branded = applyEmailBranding(raw, branding);
	assert.equal(branded.subject, 'Your sign-in code for the Badger Agents Hub');
	assert.ok(branded.text.includes('Badger Agents Hub'));
	assert.ok(branded.html.includes('Badger Agents <span'));
	assert.ok(branded.html.includes('https://discord.gg/new-invite'));
	assert.ok(branded.html.includes('https://github.com/badger-agents'));
	assert.ok(!branded.html.includes('https://discord.gg/qguxP6h8Nm'));
});

test('syncCommunityStats fetches Discord member count, caches for 6h, and siteFeed emits exact live counts', async () => {
	const { sql, db } = setupDb();
	assert.equal(discordInviteCode('https://discord.gg/qguxP6h8Nm'), 'qguxP6h8Nm');
	assert.equal(discordInviteCode('https://discord.com/invite/abc123?utm=1'), 'abc123');
	assert.equal(discordInviteCode('https://example.com/nope'), null);

	let discordCalls = 0;
	const fakeFetch = (async (input: string) => {
		discordCalls++;
		assert.match(String(input), /discord\.com\/api\/v10\/invites\/.+\?with_counts=true$/);
		return Response.json({ approximate_member_count: 571 });
	}) as typeof fetch;

	const t0 = Date.parse('2026-11-28T00:00:00Z');
	const res1 = await syncCommunityStats({ DB: db } as never, { now: t0, fetchImpl: fakeFetch });
	assert.equal(res1.discord, 571);
	assert.equal(discordCalls, 1);

	// Within the 6-hour TTL, Discord is not refetched.
	const res2 = await syncCommunityStats({ DB: db } as never, { now: t0 + 60_000, fetchImpl: fakeFetch });
	assert.equal(res2.discord, null);
	assert.equal(discordCalls, 1);

	// Simulate cached Google Group count in meta and verify siteFeed emits exact counts (approx: false).
	sql.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('live_stat_mailing', '418')").run();
	const feed = await siteFeed(db);
	const items = feed.sections.stats.items as { key: string; n: number; approx: boolean }[];
	const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
	assert.equal(byKey.discord.n, 571);
	assert.equal(byKey.discord.approx, false);
	assert.equal(byKey.mailing.n, 418);
	assert.equal(byKey.mailing.approx, false);
	assert.equal(byKey.team.n, 4);
	assert.equal(byKey.team.approx, false);
});

test('siteFeed uses live members.title and members.linkedin as SSOT and saving board without title never clears members.title', async () => {
	const { sql, db } = setupDb();
	sql.exec("ALTER TABLE members ADD COLUMN linkedin TEXT NOT NULL DEFAULT ''");
	sql.prepare("UPDATE members SET title = 'Founder, President, Head of Hardware', linkedin = 'https://www.linkedin.com/in/evan-live/' WHERE id = 1").run();
	sql.prepare("UPDATE members SET title = 'Head of Business', linkedin = 'https://www.linkedin.com/in/zahra-live/' WHERE id = 2").run();

	// Save board cards with stale JSON titles/linkedins (and then without title/linkedin as the simplified form does).
	await saveSection(
		db,
		'board',
		{
			heading: 'Board',
			members: [
				{ member: 1, officeHours: 'https://cal.com/evan', photo: '', blurb: '' },
				{ member: 2, officeHours: 'https://cal.com/zahra', photo: '', blurb: '' }
			]
		},
		1,
		'Update office hours only'
	);

	// members.title must NOT be wiped when board section omits title.
	const evanRow = sql.prepare('SELECT title FROM members WHERE id = 1').get() as { title: string };
	assert.equal(evanRow.title, 'Founder, President, Head of Hardware');

	// siteFeed must emit live members.title and members.linkedin directly.
	const feed = await siteFeed(db);
	const boardMembers = feed.sections.board.members as { name: string; title: string; linkedin: string }[];
	assert.deepEqual(
		boardMembers.map((m) => ({ name: m.name, title: m.title, linkedin: m.linkedin })),
		[
			{ name: 'Evan Liu', title: 'Founder, President, Head of Hardware', linkedin: 'https://www.linkedin.com/in/evan-live/' },
			{ name: 'Zahra Moosani', title: 'Head of Business', linkedin: 'https://www.linkedin.com/in/zahra-live/' }
		]
	);
});

test('knowledgeText and formatTeamStructureMarkdown render live subteams, scopes, leads, and exec titles from D1', async () => {
	const { sql, db } = setupDb();
	sql.exec(`
		CREATE TABLE subteams (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			team_id INTEGER NOT NULL,
			name TEXT NOT NULL,
			description TEXT NOT NULL DEFAULT '',
			archived INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE subteam_members (
			subteam_id INTEGER NOT NULL,
			team_id INTEGER NOT NULL,
			member_id INTEGER NOT NULL,
			PRIMARY KEY (subteam_id, member_id)
		);
		UPDATE members SET title = 'Founder, President, Head of Hardware' WHERE id = 1;
		UPDATE team_members SET title = 'Electrical Lead' WHERE team_id = 2 AND member_id = 3;
		INSERT INTO subteams (id, team_id, name, description) VALUES
			(10, 2, 'Electrical', 'RF circuits, nRF5340 BLE, and PCB design.');
		INSERT INTO subteam_members (subteam_id, team_id, member_id) VALUES (10, 2, 3);
	`);

	const text = await knowledgeText(db, true);
	assert.ok(text.includes('## Executive Board'));
	assert.ok(text.includes('**Evan Liu** — Founder, President, Head of Hardware'));
	assert.ok(text.includes('## Subteams'));
	assert.ok(text.includes('### Electrical (Lead: Alice Builder)'));
	assert.ok(text.includes('RF circuits, nRF5340 BLE, and PCB design.'));

	const md = formatTeamStructureMarkdown(
		'project',
		[{ id: 3, name: 'Alice Builder', role: 'member', is_lead: 1, title: 'Electrical Lead' }],
		[{ id: 10, name: 'Electrical', description: 'PCB design', archived: 0 }],
		[{ subteam_id: 10, member_id: 3 }]
	);
	assert.equal(md, '## Subteams\n\n### Electrical (Lead: Alice Builder)\nPCB design');
});

