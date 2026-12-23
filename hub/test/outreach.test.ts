import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { addOutreach, bulkDeleteOutreach, bulkUpdateOutreach, isBulkField, listOutreach, parseOutreachIds } from '../src/lib/server/outreach.ts';
import { OUTREACH_LABEL } from '../src/lib/ui.ts';

function fakeDb() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE outreach (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL DEFAULT '',
			organization TEXT NOT NULL DEFAULT '',
			scope TEXT NOT NULL DEFAULT '',
			kind TEXT NOT NULL DEFAULT '',
			region TEXT NOT NULL DEFAULT '',
			email TEXT NOT NULL DEFAULT '',
			phone TEXT NOT NULL DEFAULT '',
			link TEXT NOT NULL DEFAULT '',
			purpose TEXT NOT NULL DEFAULT '',
			owner TEXT NOT NULL DEFAULT '',
			status TEXT NOT NULL DEFAULT '',
			priority TEXT NOT NULL DEFAULT '',
			amount TEXT NOT NULL DEFAULT '',
			outcome TEXT NOT NULL DEFAULT '',
			notes TEXT NOT NULL DEFAULT '',
			source TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
		);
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
	return {
		prepare,
		batch: async (stmts: { run: () => Promise<unknown> }[]) => Promise.all(stmts.map((s) => s.run()))
	} as unknown as D1Database;
}

const emptyContact = (organization: string) => ({
	organization,
	name: '',
	scope: 'External',
	kind: 'Company',
	region: 'Madison',
	email: '',
	phone: '',
	link: '',
	purpose: '',
	owner: 'Evan',
	status: 'Not contacted',
	priority: 'Medium',
	amount: '',
	outcome: '',
	notes: '',
	source: ''
});

test('parseOutreachIds keeps unique positive integers and ignores invalid entries', () => {
	assert.deepEqual(parseOutreachIds(['3', '1', '3', '0', '-2', 'abc', '2.5', '7']), [3, 1, 7]);
	assert.deepEqual(parseOutreachIds('42'), [42]);
	assert.deepEqual(parseOutreachIds(undefined), []);
});

test('isBulkField allows only bulk-editable columns', () => {
	for (const ok of ['status', 'priority', 'scope', 'kind', 'owner', 'region']) assert.equal(isBulkField(ok), true);
	for (const bad of ['email', 'id', 'notes', 'status; DROP TABLE outreach', '']) assert.equal(isBulkField(bad), false);
});

test('bulkUpdateOutreach updates selected contacts across chunks and leaves others untouched', async () => {
	const db = fakeDb();
	const ids: number[] = [];
	for (let i = 0; i < 95; i++) ids.push(await addOutreach(db, emptyContact(`Org ${i}`)));

	const toUpdate = ids.slice(0, 90);
	const changed = await bulkUpdateOutreach(db, toUpdate, 'status', 'Reached out');
	assert.equal(changed, 90);

	const rows = await listOutreach(db, { q: '', status: '', kind: '' });
	const updated = rows.filter((r) => r.status === 'Reached out');
	const untouched = rows.filter((r) => r.status === 'Not contacted');
	assert.equal(updated.length, 90);
	assert.equal(untouched.length, 5);

	// Blank value clears the field on selected contacts.
	assert.equal(await bulkUpdateOutreach(db, [ids[0], ids[1]], 'owner', '   '), 2);
	const afterClear = await listOutreach(db, { q: '', status: '', kind: '' });
	assert.equal(afterClear.filter((r) => r.owner === '').length, 2);
});

test('bulkDeleteOutreach removes selected contacts across chunks and keeps unselected ones', async () => {
	const db = fakeDb();
	const ids: number[] = [];
	for (let i = 0; i < 95; i++) ids.push(await addOutreach(db, emptyContact(`Org ${i}`)));

	const removed = await bulkDeleteOutreach(db, ids.slice(0, 90));
	assert.equal(removed, 90);

	const remaining = await listOutreach(db, { q: '', status: '', kind: '' });
	assert.equal(remaining.length, 5);
	assert.deepEqual(remaining.map((r) => r.id).sort((a, b) => a - b), ids.slice(90));
});

test('OUTREACH_LABEL uses Outreach/Grants as the single canonical label', () => {
	assert.equal(OUTREACH_LABEL, 'Outreach/Grants');
});
