import { pageMediaUrl, safeEmbedUrl, xEmbedUrl } from '../src/lib/meet.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { canEdit, createPage, pageBySlug, teamDocuments } from '../src/lib/server/knowledge.ts';
import { MeetingRoom } from '../src/lib/server/meeting-room.ts';
import {
	createOwnerSlide,
	deleteOwnerSlide,
	listOwnerSlides,
	reorderOwnerSlides,
	updateOwnerSlide
} from '../src/lib/server/slides.ts';
import {
	buildRecordingManifest,
	completeRecordingTrack,
	createSlide,
	deleteRecordingSession,
	deleteSlide,
	finishRecordingSession,
	listRecordingSessions,
	listSlides,
	meetGuestToken,
	reorderSlides,
	startRecordingSession,
	startRecordingTrack,
	streamR2Object,
	uploadRecordingTrackPart,
	uploadRecordingTrackSingle,
	verifyMeetGuestToken,
	meetJoinWindow
} from '../src/lib/server/meet-studio.ts';
import { sanitizeArticleHtml } from '../src/lib/meet.ts';
import type { Env, MeetingRow, Viewer } from '../src/lib/types.ts';

function fakeD1(sql: DatabaseSync): D1Database {
	const wrap = (query: string, bound: unknown[] = []): D1PreparedStatement => ({
		bind(...args: unknown[]) {
			return wrap(query, args);
		},
		async first<T>() {
			const stmt = sql.prepare(query);
			const row = stmt.get(...(bound as any[]));
			return (row ?? null) as T | null;
		},
		async all<T>() {
			const stmt = sql.prepare(query);
			const results = stmt.all(...(bound as any[])) as T[];
			return { results, success: true, meta: {} as any };
		},
		async run() {
			const stmt = sql.prepare(query);
			const info = stmt.run(...(bound as any[]));
			return { success: true, meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) } as any, results: [] };
		},
		async raw() { return [] as any; }
	} as unknown as D1PreparedStatement);
	return {
		prepare: (q: string) => wrap(q),
		async batch(stmts: D1PreparedStatement[]) {
			const out = [];
			for (const s of stmts) out.push(await s.run());
			return out;
		}
	} as unknown as D1Database;
}

function fakeR2() {
	const store = new Map<string, { bytes: Uint8Array; contentType: string }>();
	const multiparts = new Map<string, { key: string; contentType: string; parts: Map<number, Uint8Array>; aborted: boolean }>();
	const bucket = {
		store,
		multiparts,
		async put(key: string, value: ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }) {
			const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
			store.set(key, { bytes, contentType: opts?.httpMetadata?.contentType ?? 'application/octet-stream' });
			return { key, size: bytes.byteLength };
		},
		async head(key: string) {
			const entry = store.get(key);
			return entry ? { key, size: entry.bytes.byteLength, httpMetadata: { contentType: entry.contentType } } : null;
		},
		async get(key: string, opts?: { range?: { offset?: number; length?: number } }) {
			const entry = store.get(key);
			if (!entry) return null;
			const start = opts?.range?.offset ?? 0;
			const slice = opts?.range?.length !== undefined ? entry.bytes.slice(start, start + opts.range.length) : entry.bytes.slice(start);
			return {
				key,
				size: entry.bytes.byteLength,
				httpMetadata: { contentType: entry.contentType },
				body: new ReadableStream({
					start(ctrl) {
						ctrl.enqueue(slice);
						ctrl.close();
					}
				})
			};
		},
		async delete(key: string | string[]) {
			for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
		},
		async createMultipartUpload(key: string, opts?: { httpMetadata?: { contentType?: string } }) {
			const uploadId = `mp-${multiparts.size + 1}`;
			multiparts.set(uploadId, { key, contentType: opts?.httpMetadata?.contentType ?? 'video/webm', parts: new Map(), aborted: false });
			return { key, uploadId };
		},
		resumeMultipartUpload(key: string, uploadId: string) {
			return {
				async uploadPart(partNumber: number, data: ArrayBuffer | Uint8Array) {
					const mp = multiparts.get(uploadId);
					if (!mp || mp.aborted) throw new Error('Upload aborted');
					const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
					mp.parts.set(partNumber, bytes);
					return { partNumber, etag: `etag-${partNumber}-${bytes.byteLength}` };
				},
				async complete(parts: Array<{ partNumber: number; etag: string }>) {
					const mp = multiparts.get(uploadId);
					if (!mp || mp.aborted) throw new Error('Upload missing');
					const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
					const total = sorted.reduce((sum, p) => sum + (mp.parts.get(p.partNumber)?.byteLength ?? 0), 0);
					const merged = new Uint8Array(total);
					let off = 0;
					for (const p of sorted) {
						const chunk = mp.parts.get(p.partNumber)!;
						merged.set(chunk, off);
						off += chunk.byteLength;
					}
					store.set(key, { bytes: merged, contentType: mp.contentType });
					return { key, size: total };
				},
				async abort() {
					const mp = multiparts.get(uploadId);
					if (mp) mp.aborted = true;
				}
			};
		}
	};
	return bucket as unknown as R2Bucket & { store: typeof store; multiparts: typeof multiparts };
}

function setupStudioDb() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', title TEXT NOT NULL DEFAULT '', discord TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'project', archived INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE meetings (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'event', all_leads INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL DEFAULT '', end_time TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', host_id INTEGER, cohost_id INTEGER);
		CREATE TABLE kb_pages (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, area TEXT NOT NULL DEFAULT 'Club', team_id INTEGER UNIQUE, audience TEXT NOT NULL DEFAULT 'members', sort INTEGER NOT NULL DEFAULT 0, removed_at TEXT NOT NULL DEFAULT '');
		INSERT INTO members (id, name, email, role) VALUES (1, 'Evan Liu', 'eliu59@wisc.edu', 'exec');
		INSERT INTO teams (id, name, kind) VALUES (1, 'Exec Board', 'exec');
		INSERT INTO meetings (id, team_id, kind, title, date, time, end_time, host_id) VALUES (121, 1, 'event', 'Weekly Open AI Meeting', '2026-12-20', '13:30', '15:00', 1);
	`);
	sql.exec(readFileSync(new URL('../migrations/0097_meeting_studio.sql', import.meta.url), 'utf8'));
	sql.exec(readFileSync(new URL('../migrations/0098_hub_docs_and_slides.sql', import.meta.url), 'utf8'));
	return fakeD1(sql);
}

test('meetGuestToken verifies valid HMAC and rejects tampered tokens', async () => {
	const env = { APP_SECRET: 'test-secret-key' };
	const tok = await meetGuestToken(env, 121);
	assert.equal(await verifyMeetGuestToken(env, 121, tok), true);
	assert.equal(await verifyMeetGuestToken(env, 122, tok), false);
	assert.equal(await verifyMeetGuestToken(env, 121, tok.slice(0, -1) + 'X'), false);
	assert.equal(await verifyMeetGuestToken(env, 121, ''), false);
});

test('sanitizeArticleHtml preserves dark reader markup and strips XSS', () => {
	const dirty = `<h2>Meet Skydive</h2><p>Fast <a href="https://openai.com/index/meet-skydive/" onclick="alert(1)">link</a></p><script>evil()</script><img src="/meet/121/media/demo.png" onerror="alert(2)" alt="Demo"><video src="/meet/121/media/hero.mp4"></video><a href="javascript:alert(3)">bad</a>`;
	const clean = sanitizeArticleHtml(dirty);
	assert.match(clean, /<h2>Meet Skydive<\/h2>/);
	assert.match(clean, /href="https:\/\/openai\.com\/index\/meet-skydive\/"/);
	assert.match(clean, /<img src="\/meet\/121\/media\/demo\.png" alt="Demo" loading="lazy" \/>/);
	assert.match(clean, /<video controls playsinline preload="metadata" src="\/meet\/121\/media\/hero\.mp4">/);
	assert.doesNotMatch(clean, /<script|onclick|onerror|javascript:/i);
});

test('slide CRUD, reordering, and R2 media cleanup work end-to-end', async () => {
	const DB = setupStudioDb();
	const FILES = fakeR2();
	const env = { DB, FILES } as unknown as Pick<Env, 'DB' | 'FILES'>;
	await FILES.put('meet-media/121/hero.mp4', new Uint8Array([1, 2, 3, 4]), { httpMetadata: { contentType: 'video/mp4' } });

	const s1 = await createSlide(DB, 121, 1, { kind: 'title', title: 'Intro', meta: { bullets: ['Skydive'] } });
	const s2 = await createSlide(DB, 121, 1, { kind: 'video', title: 'Hero Demo', media_key: 'meet-media/121/hero.mp4', media_type: 'video/mp4' });
	const s3 = await createSlide(DB, 121, 1, { kind: 'article', title: 'Meet Skydive', body_html: '<p>Full text</p>' });

	await reorderSlides(DB, 121, [s3.id, s1.id, s2.id]);
	const ordered = await listSlides(DB, 121);
	assert.deepEqual(ordered.map((s) => s.title), ['Meet Skydive', 'Intro', 'Hero Demo']);

	assert.equal(await deleteSlide(env, 121, s2.id), true);
	assert.equal(FILES.store.has('meet-media/121/hero.mp4'), false);
});

test('multi-track ISO recording supports R2 multipart upload, single-shot upload, crash recovery, HTTP 206 Range streaming, and agent manifest', async () => {
	const DB = setupStudioDb();
	const FILES = fakeR2();
	const env = { DB, FILES } as unknown as Pick<Env, 'DB' | 'FILES'>;
	const viewer = { id: 1, name: 'Evan Liu', email: 'eliu59@wisc.edu', role: 'exec' } as Viewer;

	const session = await startRecordingSession(DB, 121, viewer, 'Open AI Call Dec 20');
	assert.equal(session.status, 'recording');

	// Track 1: Host multi-part camera ISO (2 parts -> normal complete)
	const camHost = await startRecordingTrack(env, 121, session.id, {
		kind: 'camera', label: 'Evan Liu', peerId: 'peer-1', memberId: 1, mediaType: 'video/webm', width: 1280, height: 720, offsetMs: 0
	});
	await uploadRecordingTrackPart(env, 121, camHost.trackId, 1, new Uint8Array([10, 11, 12, 13]).buffer);
	await uploadRecordingTrackPart(env, 121, camHost.trackId, 2, new Uint8Array([14, 15, 16]).buffer);
	const doneHost = await completeRecordingTrack(env, 121, camHost.trackId, 120);
	assert.equal(doneHost.status, 'ready');
	assert.equal(doneHost.size, 7);

	// Track 2: Presentation ISO (short single-shot upload -> aborts unused multipart & puts directly)
	const pres = await startRecordingTrack(env, 121, session.id, {
		kind: 'presentation', label: 'Presentation & Slides', peerId: 'peer-1', memberId: 1, mediaType: 'video/webm', offsetMs: 120
	});
	const donePres = await uploadRecordingTrackSingle(env, 121, pres.trackId, new Uint8Array([1, 2, 3, 4, 5]).buffer, 119);
	assert.equal(donePres.status, 'ready');
	assert.equal(donePres.size, 5);
	assert.equal(FILES.multiparts.get(pres.uploadId)?.aborted, true);

	// Track 3: Remote participant camera ISO that crashes after uploading part 1 (never calls complete!)
	const camGuest = await startRecordingTrack(env, 121, session.id, {
		kind: 'camera', label: 'Ryan Khalili', peerId: 'peer-2', memberId: null, mediaType: 'video/webm', offsetMs: 450
	});
	await uploadRecordingTrackPart(env, 121, camGuest.trackId, 1, new Uint8Array([20, 21, 22, 23, 24]).buffer);

	// Finish session -> should auto-recover camGuest's uploaded part into a ready R2 object!
	const finished = await finishRecordingSession(env, 121, session.id, {
		durationSec: 120,
		timeline: [
			{ tMs: 0, type: 'slide', slideIndex: 0, title: 'Intro' },
			{ tMs: 4200, type: 'speaker', peerId: 'peer-1', name: 'Evan Liu', active: true },
			{ tMs: 18500, type: 'speaker', peerId: 'peer-2', name: 'Ryan Khalili', active: true }
		]
	});
	assert.equal(finished?.status, 'ready');
	assert.equal(finished?.tracks.length, 3);
	const recoveredGuest = finished!.tracks.find((t) => t.id === camGuest.trackId)!;
	assert.equal(recoveredGuest.status, 'ready');
	assert.equal(recoveredGuest.size, 5);
	assert.deepEqual([...FILES.store.get(camGuest.r2Key)!.bytes], [20, 21, 22, 23, 24]);

	// HTTP 206 Range streaming check on merged host camera track
	const rangeRes = await streamR2Object(FILES, camHost.r2Key, new Request('https://hub.agenticaiuw.com/stream', { headers: { Range: 'bytes=2-5' } }));
	assert.equal(rangeRes.status, 206);
	assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-5/7');
	assert.deepEqual([...new Uint8Array(await rangeRes.arrayBuffer())], [12, 13, 14, 15]);

	// Agent editing manifest JSON check
	const manifest = await buildRecordingManifest(DB, { id: 121, title: 'Weekly Open AI Meeting' } as MeetingRow, session.id, 'https://hub.agenticaiuw.com');
	assert.equal(manifest?.format, 'agenticaiuw-meet-iso-v1');
	assert.equal(manifest?.styleHint, 'multi-cam-podcast');
	assert.equal(manifest?.tracks.length, 3);
	assert.equal(manifest?.timeline.length, 3);
	assert.equal(manifest?.tracks.find((t) => t.label === 'Ryan Khalili')?.offsetMs, 450);

	// Delete session cleans up all R2 keys & DB rows
	assert.equal(await deleteRecordingSession(env, 121, session.id), true);
	assert.equal((await listRecordingSessions(DB, 121)).length, 0);
	assert.equal(FILES.store.size, 0);
});

test('MeetingRoom syncs slides, article scroll, video playback, recording state, chat, and hydrates late joiners', async () => {
	class FakeWs {
		sent: any[] = [];
		att: unknown = null;
		closed = false;
		send(s: string) { this.sent.push(JSON.parse(s)); }
		serializeAttachment(v: unknown) { this.att = v; }
		deserializeAttachment() { return this.att; }
		close() { this.closed = true; }
	}
	const sockets: FakeWs[] = [];
	const kv = new Map<string, unknown>();
	const ctx = {
		acceptWebSocket(ws: FakeWs) { sockets.push(ws); },
		getWebSockets() { return sockets.filter((s) => !s.closed); },
		storage: {
			async get(k: string) { return kv.get(k); },
			async put(obj: Record<string, unknown>) { for (const [k, v] of Object.entries(obj)) kv.set(k, v); }
		}
	};
	const origPair = (globalThis as any).WebSocketPair;
	const origResp = globalThis.Response;
	(globalThis as any).WebSocketPair = function () { return { 0: new FakeWs(), 1: new FakeWs() }; };
	class UpgradeResp extends origResp {
		override readonly webSocket: WebSocket | null = null;
		constructor(body: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
			if (init?.status === 101) {
				super(null, { status: 200 });
				Object.defineProperty(this, 'status', { value: 101 });
				Object.defineProperty(this, 'webSocket', { value: init.webSocket ?? null });
			} else super(body, init);
		}
	}
	(globalThis as any).Response = UpgradeResp;

	try {
		const room = new MeetingRoom(ctx as unknown as DurableObjectState);
		await room.fetch(new Request('https://hub/meeting-121/ws?mic=1&cam=1', { headers: { upgrade: 'websocket', 'x-member-id': '1', 'x-member-name': 'Evan Liu' } }));
		const ws1 = sockets[0];

		// Presenter starts slide 2, scrolls article to 0.42, starts recording, posts chat
		await room.webSocketMessage(ws1 as unknown as WebSocket, JSON.stringify({ type: 'deck', active: true, slideIndex: 2, scrollRatio: 0.42, videoPlaying: true, videoTime: 12.5 }));
		await room.webSocketMessage(ws1 as unknown as WebSocket, JSON.stringify({ type: 'recording', active: true, sessionId: 'sess-99', startedEpochMs: 1700000000000 }));
		await room.webSocketMessage(ws1 as unknown as WebSocket, JSON.stringify({ type: 'chat', text: 'Check out Skydive!' }));

		// Late joiner receives exact deck scroll, video state, recording sessionId, and chat history in welcome
		await room.fetch(new Request('https://hub/meeting-121/ws?mic=1&cam=1', { headers: { upgrade: 'websocket', 'x-member-id': '2', 'x-member-name': 'Ryan' } }));
		const ws2 = sockets[1];
		const welcome2 = ws2.sent[0];
		assert.equal(welcome2.deck.active, true);
		assert.equal(welcome2.deck.slideIndex, 2);
		assert.equal(welcome2.deck.scrollRatio, 0.42);
		assert.equal(welcome2.deck.videoTime, 12.5);
		assert.equal(welcome2.deck.videoPlaying, true);
		assert.equal(welcome2.recording.active, true);
		assert.equal(welcome2.recording.sessionId, 'sess-99');
		assert.equal(welcome2.chat.length, 1);
		assert.equal(welcome2.chat[0].text, 'Check out Skydive!');
	} finally {
		(globalThis as any).WebSocketPair = origPair;
		(globalThis as any).Response = origResp;
	}
});

test('meetJoinWindow enforces 5-minute pre-start join gate in club timezone', () => {
	const m = { date: '2026-12-20', time: '13:30' };
	// 13:24:59 CST = 19:24:59 UTC -> locked
	const locked = meetJoinWindow(m, 'America/Chicago', Date.parse('2026-12-20T19:24:59Z'));
	assert.equal(locked.isOpen, false);
	assert.equal(locked.opensAtMs, Date.parse('2026-12-20T19:25:00Z'));
	assert.equal(locked.startAtMs, Date.parse('2026-12-20T19:30:00Z'));

	// 13:25:00 CST = 19:25:00 UTC -> open
	const open = meetJoinWindow(m, 'America/Chicago', Date.parse('2026-12-20T19:25:00Z'));
	assert.equal(open.isOpen, true);

	// Unscheduled meeting -> always open
	const adhoc = meetJoinWindow({ date: '2026-12-20', time: '' }, 'America/Chicago', Date.parse('2026-12-20T18:00:00Z'));
	assert.equal(adhoc.isOpen, true);
});

test('xEmbedUrl converts X/Twitter post URLs to dark interactive embeds', () => {
	assert.equal(
		xEmbedUrl('https://x.com/NVIDIAAI/status/2134458337437864235?s=20'),
		'https://platform.twitter.com/embed/Tweet.html?id=2134458337437864235&theme=dark&dnt=true'
	);
	assert.equal(
		safeEmbedUrl('https://x.com/OpenAIDevs/status/2133972228052074998'),
		'https://platform.twitter.com/embed/Tweet.html?id=2133972228052074998&theme=dark&dnt=true'
	);
	assert.equal(xEmbedUrl('https://example.com/not-a-tweet'), null);
});

test('Hub slide decks & team documents share meeting_slides table, enforce permissions, and clean up R2 media', async () => {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', title TEXT NOT NULL DEFAULT '', discord TEXT NOT NULL DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'project', archived INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE team_members (team_id INTEGER NOT NULL, member_id INTEGER NOT NULL, is_lead INTEGER NOT NULL DEFAULT 0, can_manage_page INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '');
		CREATE TABLE meetings (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'event', all_leads INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL DEFAULT '', end_time TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', host_id INTEGER, cohost_id INTEGER);
		CREATE TABLE kb_pages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			slug TEXT NOT NULL UNIQUE,
			title TEXT NOT NULL,
			area TEXT NOT NULL DEFAULT 'Club',
			team_id INTEGER UNIQUE,
			audience TEXT NOT NULL DEFAULT 'members',
			sort INTEGER NOT NULL DEFAULT 0,
			has_social_calendar INTEGER NOT NULL DEFAULT 0,
			created_by INTEGER,
			created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			removed_at TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE kb_versions (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			page_id INTEGER NOT NULL,
			body TEXT NOT NULL DEFAULT '',
			edited_by INTEGER,
			edited_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
			note TEXT NOT NULL DEFAULT ''
		);
		INSERT INTO members (id, name, email, role) VALUES (1, 'Evan Liu', 'eliu59@wisc.edu', 'exec'), (2, 'Alice Member', 'alice@wisc.edu', 'member'), (3, 'Bob Outsider', 'bob@wisc.edu', 'member');
		INSERT INTO teams (id, name, kind) VALUES (8, 'Business', 'project');
		INSERT INTO team_members (team_id, member_id) VALUES (8, 2);
		INSERT INTO meetings (id, team_id, kind, title, date, host_id) VALUES (121, 8, 'meeting', 'Business Sync', '2026-12-27', 1);
		INSERT INTO kb_pages (slug, title, area, team_id) VALUES ('business', 'Business', 'Teams', 8);
	`);
	sql.exec(readFileSync(new URL('../migrations/0097_meeting_studio.sql', import.meta.url), 'utf8'));
	sql.exec(readFileSync(new URL('../migrations/0098_hub_docs_and_slides.sql', import.meta.url), 'utf8'));
	const DB = fakeD1(sql);
	const FILES = fakeR2();
	const env = { DB, FILES } as unknown as Pick<Env, 'DB' | 'FILES'>;

	const execViewer = { id: 1, name: 'Evan Liu', email: 'eliu59@wisc.edu', role: 'exec', teamIds: new Set<number>(), leadOf: new Set<number>() } as Viewer;
	const memberViewer = { id: 2, name: 'Alice Member', email: 'alice@wisc.edu', role: 'member', teamIds: new Set<number>([8]), leadOf: new Set<number>() } as Viewer;
	const outsiderViewer = { id: 3, name: 'Bob Outsider', email: 'bob@wisc.edu', role: 'member', teamIds: new Set<number>(), leadOf: new Set<number>() } as Viewer;

	const deckSlug = await createPage(DB, execViewer, {
		title: 'Sponsor Pitch Deck',
		area: 'Business',
		audience: 'members',
		owner_team_id: 8,
		doc_kind: 'slides'
	});
	const docSlug = await createPage(DB, memberViewer, {
		title: 'Grant Checklist',
		area: 'Business',
		audience: 'members',
		owner_team_id: 8,
		doc_kind: 'doc'
	});

	const deckPage = (await pageBySlug(DB, deckSlug))!;
	assert.equal(deckPage.doc_kind, 'slides');
	assert.equal(deckPage.owner_team_id, 8);
	assert.equal(await canEdit(DB, memberViewer, deckPage), true);
	assert.equal(await canEdit(DB, outsiderViewer, deckPage), false);

	const mediaKey = `slide-media/page-${deckPage.id}/hero.png`;
	await FILES.put(mediaKey, new Uint8Array([9, 8, 7]), { httpMetadata: { contentType: 'image/png' } });
	assert.equal(pageMediaUrl(deckSlug, mediaKey), `/handbook/${deckSlug}/media/hero.png`);

	const s1 = await createOwnerSlide(DB, { kind: 'page', id: deckPage.id }, 1, { kind: 'title', title: 'Cover', meta: { eyebrow: '2026' } });
	const s2 = await createOwnerSlide(DB, { kind: 'page', id: deckPage.id }, 2, { kind: 'image', title: 'Campus Reach', media_key: mediaKey, media_type: 'image/png' });
	const updated = await updateOwnerSlide(DB, { kind: 'page', id: deckPage.id }, s1.id, { subtitle: 'Agentic AI UW' });
	assert.equal(updated?.subtitle, 'Agentic AI UW');

	await reorderOwnerSlides(DB, { kind: 'page', id: deckPage.id }, [s2.id, s1.id]);
	assert.deepEqual((await listOwnerSlides(DB, { kind: 'page', id: deckPage.id })).map((x) => x.title), ['Campus Reach', 'Cover']);

	const docs = await teamDocuments(DB, memberViewer, 8);
	assert.equal(docs.length, 2);
	assert.equal(docs.find((d) => d.slug === deckSlug)?.slide_count, 2);
	assert.equal(docs.find((d) => d.slug === docSlug)?.doc_kind, 'doc');

	assert.equal(await deleteOwnerSlide(env, { kind: 'page', id: deckPage.id }, s2.id), true);
	assert.equal(FILES.store.has(mediaKey), false);

	// Meeting slides still coexist in the same table cleanly after 0098
	const ms = await createSlide(DB, 121, 1, { kind: 'title', title: 'Meeting Intro' });
	assert.equal(ms.meeting_id, 121);
	assert.equal((await listSlides(DB, 121)).length, 1);

	// CHECK constraint rejects orphaned or dual-owned slides
	assert.throws(() => {
		sql.prepare("INSERT INTO meeting_slides (id, meeting_id, kb_page_id, position, kind, title) VALUES ('bad-1', NULL, NULL, 0, 'title', 'Bad')").run();
	});
	assert.throws(() => {
		sql.prepare("INSERT INTO meeting_slides (id, meeting_id, kb_page_id, position, kind, title) VALUES ('bad-2', 121, ?, 0, 'title', 'Bad')").run(deckPage.id);
	});
});
