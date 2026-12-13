import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createShareToken, isLinkPreviewBot, verifyShareToken } from '../src/lib/server/files.ts';
import { findMemberByDiscord, normalizeDiscordHandle } from '../src/lib/server/auth.ts';

function fakeDb() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, discord TEXT NOT NULL, active INTEGER NOT NULL);
		INSERT INTO members VALUES
			(1, 'Alex Rivera', 'alex@example.edu', 'exec', 'alexdev', 1),
			(2, 'Numeric User', 'num@example.edu', 'member', '123456789012345678', 1),
			(3, 'With Nick', 'nick@example.edu', 'member', '@samhandle (Sam)', 1),
			(4, 'Inactive User', 'old@example.edu', 'member', 'inactive_u', 0);`);
	return {
		prepare: (q: string) => ({
			bind: (..._p: unknown[]) => ({
				all: async () => ({ results: sql.prepare(q).all() })
			}),
			all: async () => ({ results: sql.prepare(q).all() })
		})
	} as unknown as D1Database;
}

test('signed share tokens round-trip and reject tampering', async () => {
	const secret = 'test-app-secret';
	const token = await createShareToken(secret, { kind: 'photo-group', group: 'Kickoff' });
	assert.deepEqual(await verifyShareToken(secret, token), { kind: 'photo-group', group: 'Kickoff' });
	assert.equal(await verifyShareToken(secret, `${token}x`), null);
	assert.equal(await verifyShareToken('wrong-secret', token), null);
	assert.equal(await verifyShareToken(secret, 'not-a-token'), null);
});

test('isLinkPreviewBot detects Discord and rejects regular browsers', () => {
	assert.equal(isLinkPreviewBot('Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'), true);
	assert.equal(isLinkPreviewBot('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'), false);
	assert.equal(isLinkPreviewBot(null), false);
});

test('findMemberByDiscord matches verified Discord ID or username only, and ignores inactive members', async () => {
	const db = fakeDb();
	assert.equal(normalizeDiscordHandle('@AlexDev#0001'), 'alexdev');
	assert.equal((await findMemberByDiscord(db, { id: '999999999999999999', username: 'alexdev' }))?.id, 1);
	assert.equal((await findMemberByDiscord(db, { id: '123456789012345678', username: 'other' }))?.id, 2);
	assert.equal((await findMemberByDiscord(db, { id: '111111111111111111', username: 'samhandle' }))?.id, 3);
	assert.equal(await findMemberByDiscord(db, { id: '111111111111111111', username: 'inactive_u' }), null);
	assert.equal(await findMemberByDiscord(db, { id: '111111111111111111', username: 'stranger' }), null);
});
