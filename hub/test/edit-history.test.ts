import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { listEntityHistory, recordEdit, restoreOutreachSnapshot, snapshotOutreach, type OutreachSnapshot } from '../src/lib/server/history.ts';
import { addOutreach } from '../src/lib/server/outreach.ts';

function fakeDb() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'member');
		CREATE TABLE outreach (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL DEFAULT '', organization TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '',
			region TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL DEFAULT '',
			link TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', owner TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT '', amount TEXT NOT NULL DEFAULT '',
			outcome TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
		);
		CREATE TABLE outreach_people (id INTEGER PRIMARY KEY AUTOINCREMENT, outreach_id INTEGER NOT NULL, name TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');
		CREATE TABLE outreach_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, outreach_id INTEGER NOT NULL, title TEXT NOT NULL DEFAULT '', amount TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '');
		CREATE TABLE outreach_meetings (id INTEGER PRIMARY KEY AUTOINCREMENT, outreach_id INTEGER NOT NULL, meeting_date TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', attendees TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '');
		CREATE TABLE outreach_links (id INTEGER PRIMARY KEY AUTOINCREMENT, outreach_id INTEGER NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', UNIQUE(outreach_id, kind, ref_id));
		CREATE TABLE edit_history (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, action TEXT NOT NULL,
			summary TEXT NOT NULL DEFAULT '', before_json TEXT NOT NULL DEFAULT '', after_json TEXT NOT NULL DEFAULT '',
			editor_id INTEGER, editor_name TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
		);
	`);
	const prepare = (q: string) => {
		const stmt = sql.prepare(q);
		let args: unknown[] = [];
		const bound = {
			bind: (...p: unknown[]) => {
				args = p;
				return bound;
			},
			all: async () => ({ results: stmt.all(...(args as never[])) }),
			first: async (col?: string) => {
				const row = stmt.get(...(args as never[])) as Record<string, unknown> | undefined;
				if (!row) return null;
				return col ? row[col] : row;
			},
			run: async () => {
				const r = stmt.run(...(args as never[]));
				return { meta: { changes: r.changes } };
			}
		};
		return bound;
	};
	return { db: { prepare } as unknown as D1Database };
}

const emptyContact = (organization: string) => ({
	organization,
	name: '',
	scope: 'UW',
	kind: 'Grant',
	region: '',
	email: '',
	phone: '',
	link: '',
	purpose: '',
	owner: '',
	status: '',
	priority: '',
	amount: '',
	outcome: '',
	notes: '',
	source: ''
});

test('edit_history records full outreach snapshots and restores deleted links/notes/people cleanly', async () => {
	const { db } = fakeDb();
	await db.prepare("INSERT INTO members (id, name, email, role) VALUES (1, 'Alex Rivera', 'alex@example.edu', 'exec')").run();
	const id = await addOutreach(db, { ...emptyContact('CoE Org Grant'), outcome: 'Denied', notes: 'Original notes' });
	await db.prepare("INSERT INTO outreach_people (outreach_id, name, role, email) VALUES (?, 'Jane Doe', 'Advisor', 'jane@example.edu')").bind(id).run();
	await db.prepare("INSERT INTO outreach_links (outreach_id, kind, ref_id, label) VALUES (?, 'email', '112', 'CoE Grant Application')").bind(id).run();

	const before = await snapshotOutreach(db, id);
	assert.ok(before);
	assert.equal(before.people.length, 1);
	assert.equal(before.links.length, 1);

	await db.prepare("UPDATE outreach SET notes = '' WHERE id = ?").bind(id).run();
	await db.prepare('DELETE FROM outreach_links WHERE outreach_id = ?').bind(id).run();
	const after = await snapshotOutreach(db, id);
	await recordEdit(db, {
		entityType: 'outreach',
		entityId: id,
		action: 'save',
		summary: 'Edited CoE Org Grant',
		before,
		after,
		editor: { id: 1, name: 'Alex Rivera' }
	});

	const hist = await listEntityHistory(db, 'outreach', id);
	assert.equal(hist.length, 1);
	assert.equal(hist[0].editor_name, 'Alex Rivera');

	const snap = JSON.parse(hist[0].before_json) as OutreachSnapshot;
	const ok = await restoreOutreachSnapshot(db, id, snap, { id: 1, name: 'Alex Rivera' });
	assert.equal(ok, true);

	const restored = await snapshotOutreach(db, id);
	assert.equal(restored?.row.notes, 'Original notes');
	assert.equal(restored?.people.length, 1);
	assert.equal(restored?.links.length, 1);
	assert.equal(restored?.links[0].ref_id, '112');

	const hist2 = await listEntityHistory(db, 'outreach', id);
	assert.equal(hist2.length, 2);
	assert.equal(hist2[0].action, 'restore');
});

test('saves from a page that saves as you type fold into one entry per person; everything else keeps its own', async () => {
	const { db } = fakeDb();
	const rows = async () => (await db.prepare('SELECT summary, after_json, editor_id FROM edit_history ORDER BY id').bind().all()).results as { summary: string; after_json: string; editor_id: number | null }[];
	const agenda = (text: string, editorId: number) =>
		recordEdit(db, { entityType: 'meeting', entityId: 29, action: 'post', summary: 'POST /meetings/29/agenda', after: { agenda: text }, editor: { id: editorId, name: 'x' }, mergeMinutes: 30 });

	await agenda('- a', 1);
	await agenda('- a\n- b', 1);
	await agenda('- a\n- b\n- c', 1);
	// Someone else's notes on the same meeting are their own entry.
	await agenda('- theirs', 2);
	// A different thing by the same person, and a record that never folds.
	await recordEdit(db, { entityType: 'meeting', entityId: 30, action: 'post', summary: 'POST /meetings/30/agenda', after: { agenda: '- z' }, editor: { id: 1, name: 'x' }, mergeMinutes: 30 });
	await recordEdit(db, { entityType: 'task', entityId: 5, action: 'post', summary: 'POST /tasks/5/status', after: { status: 'done' }, editor: { id: 1, name: 'x' } });
	await recordEdit(db, { entityType: 'task', entityId: 5, action: 'post', summary: 'POST /tasks/5/status', after: { status: 'open' }, editor: { id: 1, name: 'x' } });

	const all = await rows();
	assert.deepEqual(
		all.map((r) => [r.summary, r.editor_id]),
		[
			['POST /meetings/29/agenda', 1],
			['POST /meetings/29/agenda', 2],
			['POST /meetings/30/agenda', 1],
			['POST /tasks/5/status', 1],
			['POST /tasks/5/status', 1]
		]
	);
	// The folded entry holds the latest save.
	assert.equal(JSON.parse(all[0].after_json).agenda, '- a\n- b\n- c');
});
