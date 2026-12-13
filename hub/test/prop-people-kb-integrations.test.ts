import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { forall, makeSqliteD1 } from './_prop.ts';
import { personTitles, splitTitles } from '../src/lib/ui.ts';
import { addPerson, deletePerson, parseGithubHandle, parseSurveyQuestions, parseWeeklyHours } from '../src/lib/server/teams.ts';
import { bulkDeleteOutreach, bulkUpdateOutreach, isBulkField, parseOutreachIds } from '../src/lib/server/outreach.ts';
import { extractExifTakenAt } from '../src/lib/server/files.ts';
import { isDiscordWebhookUrl, maskWebhookUrl, verifyGithubSignature } from '../src/lib/server/integrations.ts';
import { ingestDiscordSync, isMirrorableTextFile, listDiscordMessages, listGithubRepos } from '../src/lib/server/archive.ts';
import { commitLog, commitRevision, freeSlug } from '../src/lib/server/knowledge.ts';
import type { Viewer } from '../src/lib/types.ts';

const mkViewer = (role: 'exec' | 'member'): Viewer => ({
	id: role === 'exec' ? 1 : 2, name: role, email: `${role}@example.edu`, role, title: '', discord: '', active: 1,
	is_owner: role === 'exec' ? 1 : 0, teamIds: new Set([2]), leadOf: new Set(), business: false
});

test('P6.1 splitTitles, personTitles, parsers, and EXIF binary fuzzer', async () => {
	await forall('titles-parsers-exif', { runs: 250 }, (rng) => ({
		rawTitle: rng.pick(['Founder, President, president', 'Head of Hardware · Lead', '  VP ;  Treasurer  ', '']),
		hoursRaw: rng.pick(['10', '5.5', '6-8 hours', '200', '-5', '0', 'abc', '12.5 hrs/wk']),
		ghRaw: rng.pick(['https://github.com/octocat-1', '@good_bad', 'n/a', 'none', 'valid-user', '']),
		bytes: Uint8Array.from({ length: rng.int(0, 128) }, (_, i) => (i === 0 ? 0xff : i === 1 ? 0xd8 : rng.int(0, 255)))
	}), ({ rawTitle, hoursRaw, ghRaw, bytes }) => {
		const parts = splitTitles(rawTitle);
		assert.equal(parts.every((p) => p.length > 0), true);
		assert.equal(new Set(parts.map((p) => p.toLowerCase())).size, parts.length);
		assert.deepEqual(splitTitles(parts.join(', ')), parts);
		const multi = personTitles(rawTitle, [
			{ team_id: 2, team_name: 'Hardware', team_kind: 'project', is_lead: 1, title: 'Firmware Lead' },
			{ team_id: 3, team_name: 'Cloud', team_kind: 'project', is_lead: 1, title: 'Infra Lead' }
		]);
		assert.ok(multi.includes('Firmware Lead (Hardware)') && multi.includes('Infra Lead (Cloud)'));

		const hrs = parseWeeklyHours(hoursRaw);
		if (hrs !== null) assert.ok(hrs >= 0 && hrs <= 168 && Number.isInteger(hrs * 2));
		const gh = parseGithubHandle(ghRaw);
		if (gh !== null) assert.match(gh, /^[A-Za-z0-9-]{1,39}$/);

		// EXIF parser never throws on arbitrary/corrupted bytes
		const exif = extractExifTakenAt(bytes);
		assert.ok(exif === '' || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(exif));
	});
	const q = parseSurveyQuestions(Array.from({ length: 40 }, (_, i) => ({ id: i < 5 ? 'dup' : `q${i}`, label: `  Q ${i}  ` })));
	assert.ok(q.length <= 30);
	assert.equal(new Set(q.map((x) => x.id)).size, q.length);
});

test('P6.2 deletePerson FK safety, addPerson exec-reactivation guard, and outreach bulk chunking', async () => {
	const SCHEMA = `
		PRAGMA foreign_keys = ON;
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, role TEXT DEFAULT 'member', active INTEGER DEFAULT 1, is_owner INTEGER DEFAULT 0);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT, kind TEXT);
		CREATE TABLE team_members (team_id INTEGER REFERENCES teams(id), member_id INTEGER REFERENCES members(id) ON DELETE CASCADE);
		CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, assignee_id INTEGER REFERENCES members(id), assigned_by INTEGER REFERENCES members(id), club_needs_response INTEGER);
		CREATE TABLE task_activity (id INTEGER PRIMARY KEY, task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE, member_id INTEGER REFERENCES members(id));
		CREATE TABLE board_tasks (id TEXT PRIMARY KEY, created_by INTEGER REFERENCES members(id), completed_by INTEGER REFERENCES members(id) ON DELETE SET NULL);
		CREATE TABLE board_task_assignees (task_id TEXT REFERENCES board_tasks(id) ON DELETE CASCADE, member_id INTEGER REFERENCES members(id) ON DELETE CASCADE);
		CREATE TABLE board_task_activity (id INTEGER PRIMARY KEY, task_id TEXT REFERENCES board_tasks(id) ON DELETE CASCADE, member_id INTEGER REFERENCES members(id));
		CREATE TABLE board_task_reminders (task_id TEXT REFERENCES board_tasks(id) ON DELETE CASCADE, member_id INTEGER REFERENCES members(id));
		CREATE TABLE meetings (id INTEGER PRIMARY KEY, host_id INTEGER REFERENCES members(id) ON DELETE SET NULL, cohost_id INTEGER REFERENCES members(id) ON DELETE SET NULL, created_by INTEGER REFERENCES members(id));
		CREATE TABLE forms (id INTEGER PRIMARY KEY, created_by INTEGER REFERENCES members(id));
		CREATE TABLE form_responses (id INTEGER PRIMARY KEY, form_id INTEGER REFERENCES forms(id), member_id INTEGER REFERENCES members(id) ON DELETE SET NULL);
		CREATE TABLE club_needs_responses (member_id INTEGER PRIMARY KEY REFERENCES members(id));
		CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, member_id INTEGER REFERENCES members(id) ON DELETE CASCADE);
		CREATE TABLE member_passkeys (id TEXT PRIMARY KEY, member_id INTEGER REFERENCES members(id));
		CREATE TABLE passkey_challenges (id TEXT PRIMARY KEY, member_id INTEGER REFERENCES members(id));
		CREATE TABLE outreach (id INTEGER PRIMARY KEY, organization TEXT, status TEXT DEFAULT 'New', priority TEXT DEFAULT '', scope TEXT DEFAULT '', kind TEXT DEFAULT '', owner TEXT DEFAULT '', region TEXT DEFAULT '', updated_at TEXT DEFAULT '');
	`;
	const { sql, db } = makeSqliteD1(SCHEMA);
	sql.exec(`
		INSERT INTO members VALUES (1,'Owner','o@e.edu','exec',1,1),(2,'Deactivated Exec','de@e.edu','exec',0,0),(3,'Bob','b@e.edu','member',1,0);
		INSERT INTO teams VALUES (2,'Hardware','project');
		INSERT INTO tasks (id, title, assignee_id, assigned_by) VALUES (1,'T1',3,1),(2,'T2',1,3);
		INSERT INTO board_tasks VALUES ('bt1',3,3);
		INSERT INTO board_task_assignees VALUES ('bt1',3);
		INSERT INTO meetings VALUES (1,3,3,3);
		INSERT INTO sessions VALUES ('h1',3);
	`);
	// Project lead calling addPerson (allowExecReactivate=false) must NOT reactivate deactivated exec
	const reactivatedId = await addPerson(db, 'Deactivated Exec', 'de@e.edu', false);
	assert.equal(reactivatedId, null);
	assert.equal((sql.prepare('SELECT active FROM members WHERE id = 2').get() as { active: number }).active, 0);
	// deletePerson NEVER deletes owner, succeeds with FK ON for non-owner & preserves board_tasks/meetings
	await deletePerson(db, 1, 1);
	assert.ok(sql.prepare('SELECT id FROM members WHERE id = 1').get());
	await deletePerson(db, 3, 1);
	assert.equal(sql.prepare('SELECT id FROM members WHERE id = 3').get(), undefined);
	assert.equal((sql.prepare("SELECT created_by FROM board_tasks WHERE id = 'bt1'").get() as { created_by: number }).created_by, 1);

	// Outreach bulk chunking across 80-row boundary & allowlist
	assert.equal(isBulkField('status'), true);
	assert.equal(isBulkField('status; DROP TABLE outreach'), false);
	for (let i = 1; i <= 110; i++) sql.prepare("INSERT INTO outreach (id, organization) VALUES (?, ?)").run(i, `Org ${i}`);
	const ids = parseOutreachIds(['1', '2', '2', '95', '96', '0', '-1', 'abc']);
	assert.deepEqual(ids, [1, 2, 95, 96]);
	assert.equal(await bulkUpdateOutreach(db, Array.from({ length: 95 }, (_, i) => i + 1), 'status', 'Contacted'), 95);
	assert.equal((sql.prepare("SELECT COUNT(*) AS n FROM outreach WHERE status = 'Contacted'").get() as { n: number }).n, 95);
	assert.equal(await bulkDeleteOutreach(db, Array.from({ length: 90 }, (_, i) => i + 1)), 90);
	assert.equal((sql.prepare('SELECT COUNT(*) AS n FROM outreach').get() as { n: number }).n, 20);
});

test('P6.3 Discord/GitHub privacy fail-closed, webhook/HMAC/mirror guards, and KB hash-chain tamper detection', async () => {
	const mig38 = readFileSync('migrations/0038_knowledge.sql', 'utf8');
	const mig48 = readFileSync('migrations/0048_kb_signed_commits.sql', 'utf8');
	const mig95 = readFileSync('migrations/0095_discord_archive_and_github_code.sql', 'utf8');
	const { sql, db } = makeSqliteD1(`
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT, kind TEXT, archived INTEGER DEFAULT 0);
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1);
		INSERT INTO members VALUES (1,'Owner',1);
	` + mig38 + `
		ALTER TABLE kb_versions RENAME TO kb_revisions;
		ALTER TABLE kb_revisions ADD COLUMN public_key TEXT;
		ALTER TABLE kb_revisions ADD COLUMN social_post_id INTEGER;
	` + mig48 + mig95 + `
		INSERT INTO kb_pages (id, slug, title, area, audience, sort) VALUES (1,'ops','Ops','Club','members',1),(2,'constitution','Constitution','Club','members',2);
	`);

	// Discord privacy fails closed when channel metadata is missing (is_private IS NULL)
	await ingestDiscordSync(db, {
		channels: [{ id: 'pub', name: 'general', is_private: false }, { id: 'priv', name: 'exec', is_private: true }],
		messages: [
			{ id: 'm1', channel_id: 'pub', author_id: 'u1', author_name: 'A', content: 'hi', created_at: '2026-12-01T00:00:00Z' },
			{ id: 'm2', channel_id: 'priv', author_id: 'u1', author_name: 'A', content: 'secret', created_at: '2026-12-01T00:01:00Z' },
			{ id: 'm3', channel_id: 'unknown-chan', author_id: 'u1', author_name: 'A', content: 'unregistered', created_at: '2026-12-01T00:02:00Z' }
		]
	});
	const memMsgs = await listDiscordMessages(db, mkViewer('member'), {});
	assert.deepEqual(memMsgs.map((m) => m.id), ['m1']); // neither priv nor unknown-chan leaked!
	const execMsgs = await listDiscordMessages(db, mkViewer('exec'), {});
	assert.equal(execMsgs.length, 3);

	// Private GitHub repos hidden from non-execs
	sql.prepare("INSERT INTO github_repos (full_name, name, html_url, private, synced_at) VALUES ('org/pub','pub','https://github.com/org/pub',0,'2026-12-01'),('org/sec','sec','https://github.com/org/sec',1,'2026-12-01')").run();
	assert.deepEqual((await listGithubRepos(db, { includePrivate: false })).map((r) => r.full_name), ['org/pub']);
	assert.equal((await listGithubRepos(db, { includePrivate: true })).length, 2);

	// Webhook masking, GitHub HMAC, file mirror filter
	const wh = 'https://discord.com/api/webhooks/123456789/supersecrettokenvalue999';
	assert.equal(isDiscordWebhookUrl(wh), true);
	assert.equal(isDiscordWebhookUrl('https://evil.com/api/webhooks/1/2'), false);
	assert.equal(maskWebhookUrl(wh).includes('secrettokenvalue999'), false);
	assert.equal(isMirrorableTextFile('node_modules/a/index.js', 100), false);
	assert.equal(isMirrorableTextFile('src/app.ts', 500_000), false);
	assert.equal(isMirrorableTextFile('assets/logo.png', 1000), false);
	assert.equal(isMirrorableTextFile('src/app.ts', 1200), true);

	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('s3cr3t'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const body = '{"action":"opened"}';
	const hex = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))].map((b) => b.toString(16).padStart(2, '0')).join('');
	assert.equal(await verifyGithubSignature('s3cr3t', body, `sha256=${hex}`), true);
	assert.equal(await verifyGithubSignature('s3cr3t', body + ' ', `sha256=${hex}`), false);

	// KB commit hash-chain verification & tamper detection + reserved slugs
	await commitRevision(db, 'kb-secret', { pageId: 1, body: 'v1', editedBy: 1, note: 'init' });
	await commitRevision(db, 'kb-secret', { pageId: 1, body: 'v2', editedBy: 1, note: 'update' });
	assert.equal((await commitLog(db, 'kb-secret', 1)).every((c) => c.status === 'verified'), true);
	sql.prepare("UPDATE kb_revisions SET body = 'tampered' WHERE id = 1").run();
	assert.equal((await commitLog(db, 'kb-secret', 1)).some((c) => c.status === 'invalid'), true);
	for (const r of ['constitution', 'new', 'structure']) assert.notEqual(await freeSlug(db, r), r);
});
