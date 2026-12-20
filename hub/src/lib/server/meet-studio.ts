import { all, first, meetingById, run } from './db.ts';
import { hmac, timingSafeEqualStr } from './auth.ts';
import { clubTime, isDate, isTime } from '../dates.ts';
import { canEditMeeting } from '../perm.ts';
import {
	sanitizeArticleHtml,
	type MeetingSlide,
	type RecordingSession,
	type RecordingTimelineEvent,
	type RecordingTrack,
	type RecordingTrackKind,
	type SlideKind
} from '../meet.ts';
import type { Env, MeetingRow, Viewer } from '../types.ts';

const VALID_SLIDE_KINDS = new Set<SlideKind>(['title', 'article', 'video', 'image', 'embed']);
const VALID_TRACK_KINDS = new Set<RecordingTrackKind>(['camera', 'presentation', 'mix_audio', 'composite']);
const MAX_MEDIA_BYTES = 120 * 1024 * 1024;
const ALLOWED_MEDIA_EXT: Record<string, string> = {
	'video/mp4': 'mp4',
	'video/webm': 'webm',
	'video/quicktime': 'mov',
	'audio/webm': 'webm',
	'audio/mp4': 'm4a',
	'audio/mpeg': 'mp3',
	'audio/ogg': 'ogg',
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif'
};


export const MEET_OPEN_MINS_BEFORE = 5;

export function meetJoinWindow(
	m: Pick<MeetingRow, 'date' | 'time'>,
	timeZone: string,
	now = Date.now(),
	openMinsBefore = MEET_OPEN_MINS_BEFORE
): { startAtMs: number; opensAtMs: number; openMinsBefore: number; isOpen: boolean } {
	if (!isDate(m.date) || !isTime(m.time)) {
		return { startAtMs: 0, opensAtMs: 0, openMinsBefore, isOpen: true };
	}
	const startAtMs = clubTime(m.date, m.time, timeZone || 'America/Chicago');
	const opensAtMs = startAtMs - Math.max(0, openMinsBefore) * 60_000;
	return { startAtMs, opensAtMs, openMinsBefore, isOpen: now >= opensAtMs };
}

export const canManageMeetStudio = (v: Viewer | null, m: MeetingRow) => !!v && (canEditMeeting(v, m) || v.id === m.host_id || v.id === m.cohost_id);

/** HMAC-signed guest join token for sharing open club meetings (e.g. Sunday open calls on Discord). */
export async function meetGuestToken(env: Pick<Env, 'APP_SECRET'>, meetingId: number): Promise<string> {
	return (await hmac(env.APP_SECRET, `meet-guest:${meetingId}`)).slice(0, 24);
}

export async function verifyMeetGuestToken(env: Pick<Env, 'APP_SECRET'>, meetingId: number, token: string | null | undefined): Promise<boolean> {
	if (!token || !Number.isInteger(meetingId) || meetingId <= 0) return false;
	const expected = await meetGuestToken(env, meetingId);
	return timingSafeEqualStr(token.trim(), expected);
}


/** True if an unauthenticated visitor can reach `/meet/<id>` (either a signed guest token or an open club event). */
export async function isPublicMeetAccess(env: Env, meetingId: number, token: string | null | undefined): Promise<boolean> {
	if (!Number.isInteger(meetingId) || meetingId <= 0) return false;
	if (await verifyMeetGuestToken(env, meetingId, token)) return true;
	const m = await first<{ kind: string }>(env.DB, 'SELECT kind FROM meetings WHERE id = ?', meetingId);
	return m?.kind === 'event';
}

/** Loads a meeting for either an authenticated member (normal visibility) or a verified guest link. */
export async function loadMeetAccess(env: Env, viewer: Viewer | null, rawId: string, guestToken: string | null): Promise<{ meeting: MeetingRow; isGuest: boolean } | null> {
	const mid = Number(rawId);
	if (!Number.isInteger(mid) || mid <= 0) return null;
	if (viewer) {
		const m = await meetingById(env.DB, mid);
		if (!m) return null;
		// Execs, hosts, open club events, all-leads, or team members can access.
		if (viewer.role === 'exec' || m.kind === 'event' || m.all_leads || m.host_id === viewer.id || m.cohost_id === viewer.id || viewer.teamIds.has(m.team_id)) {
			return { meeting: m, isGuest: false };
		}
		// Check invited / multi-team membership.
		const extra = await first<{ ok: number }>(
			env.DB,
			'SELECT 1 AS ok FROM meeting_teams mt JOIN team_members tm ON tm.team_id = mt.team_id WHERE mt.meeting_id = ? AND tm.member_id = ? UNION SELECT 1 AS ok FROM meeting_invites WHERE meeting_id = ? AND member_id = ? LIMIT 1',
			mid, viewer.id, mid, viewer.id
		);
		if (extra?.ok) return { meeting: m, isGuest: false };
		if (await verifyMeetGuestToken(env, mid, guestToken)) return { meeting: m, isGuest: false };
		return null;
	}
	const m = await meetingById(env.DB, mid);
	if (!m) return null;
	if (m.kind === 'event' || (await verifyMeetGuestToken(env, mid, guestToken))) return { meeting: m, isGuest: true };
	return null;
}

export async function listSlides(db: D1Database, meetingId: number): Promise<MeetingSlide[]> {
	return all<MeetingSlide>(db, 'SELECT * FROM meeting_slides WHERE meeting_id = ? ORDER BY position ASC, created_at ASC, id ASC', meetingId).catch(() => []);
}

export async function createSlide(
	db: D1Database,
	meetingId: number,
	authorId: number | null,
	input: {
		kind?: string;
		title?: string;
		subtitle?: string;
		body_html?: string;
		source_url?: string;
		source_label?: string;
		media_key?: string;
		media_type?: string;
		poster_key?: string;
		meta?: Record<string, unknown>;
		position?: number;
	}
): Promise<MeetingSlide> {
	const kind = VALID_SLIDE_KINDS.has(input.kind as SlideKind) ? (input.kind as SlideKind) : 'title';
	const id = crypto.randomUUID();
	const maxPos = (await first<{ p: number }>(db, 'SELECT COALESCE(MAX(position), -1) AS p FROM meeting_slides WHERE meeting_id = ?', meetingId))?.p ?? -1;
	const position = typeof input.position === 'number' && Number.isFinite(input.position) ? Math.max(0, Math.floor(input.position)) : maxPos + 1;
	const title = String(input.title ?? '').trim().slice(0, 240);
	const subtitle = String(input.subtitle ?? '').trim().slice(0, 600);
	const bodyHtml = sanitizeArticleHtml(String(input.body_html ?? '')).slice(0, 180_000);
	const sourceUrl = safeHttpUrl(String(input.source_url ?? ''));
	const sourceLabel = String(input.source_label ?? '').trim().slice(0, 120);
	const mediaKey = sanitizeMediaKey(meetingId, String(input.media_key ?? ''));
	const mediaType = String(input.media_type ?? '').trim().slice(0, 80);
	const posterKey = sanitizeMediaKey(meetingId, String(input.poster_key ?? ''));
	const metaJson = JSON.stringify(input.meta ?? {}).slice(0, 8000);
	await run(
		db,
		`INSERT INTO meeting_slides (id, meeting_id, position, kind, title, subtitle, body_html, source_url, source_label, media_key, media_type, poster_key, meta_json, created_by)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, meetingId, position, kind, title, subtitle, bodyHtml, sourceUrl, sourceLabel, mediaKey, mediaType, posterKey, metaJson, authorId
	);
	return (await first<MeetingSlide>(db, 'SELECT * FROM meeting_slides WHERE id = ?', id))!;
}

export async function updateSlide(
	db: D1Database,
	meetingId: number,
	slideId: string,
	patch: {
		kind?: string;
		title?: string;
		subtitle?: string;
		body_html?: string;
		source_url?: string;
		source_label?: string;
		media_key?: string;
		media_type?: string;
		poster_key?: string;
		meta?: Record<string, unknown>;
	}
): Promise<MeetingSlide | null> {
	const existing = await first<MeetingSlide>(db, 'SELECT * FROM meeting_slides WHERE id = ? AND meeting_id = ?', slideId, meetingId);
	if (!existing) return null;
	const kind = patch.kind && VALID_SLIDE_KINDS.has(patch.kind as SlideKind) ? (patch.kind as SlideKind) : existing.kind;
	const title = typeof patch.title === 'string' ? patch.title.trim().slice(0, 240) : existing.title;
	const subtitle = typeof patch.subtitle === 'string' ? patch.subtitle.trim().slice(0, 600) : existing.subtitle;
	const bodyHtml = typeof patch.body_html === 'string' ? sanitizeArticleHtml(patch.body_html).slice(0, 180_000) : existing.body_html;
	const sourceUrl = typeof patch.source_url === 'string' ? safeHttpUrl(patch.source_url) : existing.source_url;
	const sourceLabel = typeof patch.source_label === 'string' ? patch.source_label.trim().slice(0, 120) : existing.source_label;
	const mediaKey = typeof patch.media_key === 'string' ? sanitizeMediaKey(meetingId, patch.media_key) : existing.media_key;
	const mediaType = typeof patch.media_type === 'string' ? patch.media_type.trim().slice(0, 80) : existing.media_type;
	const posterKey = typeof patch.poster_key === 'string' ? sanitizeMediaKey(meetingId, patch.poster_key) : existing.poster_key;
	const metaJson = patch.meta ? JSON.stringify(patch.meta).slice(0, 8000) : existing.meta_json;
	await run(
		db,
		`UPDATE meeting_slides SET kind = ?, title = ?, subtitle = ?, body_html = ?, source_url = ?, source_label = ?, media_key = ?, media_type = ?, poster_key = ?, meta_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		 WHERE id = ? AND meeting_id = ?`,
		kind, title, subtitle, bodyHtml, sourceUrl, sourceLabel, mediaKey, mediaType, posterKey, metaJson, slideId, meetingId
	);
	return first<MeetingSlide>(db, 'SELECT * FROM meeting_slides WHERE id = ? AND meeting_id = ?', slideId, meetingId);
}

export async function reorderSlides(db: D1Database, meetingId: number, slideIds: string[]): Promise<void> {
	const existing = await listSlides(db, meetingId);
	const known = new Set(existing.map((s) => s.id));
	const ordered = slideIds.filter((id) => known.has(id));
	for (const s of existing) if (!ordered.includes(s.id)) ordered.push(s.id);
	if (!ordered.length) return;
	await db.batch(ordered.map((id, i) => db.prepare('UPDATE meeting_slides SET position = ? WHERE id = ? AND meeting_id = ?').bind(i, id, meetingId)));
}

export async function deleteSlide(env: Pick<Env, 'DB' | 'FILES'>, meetingId: number, slideId: string): Promise<boolean> {
	const existing = await first<MeetingSlide>(env.DB, 'SELECT * FROM meeting_slides WHERE id = ? AND meeting_id = ?', slideId, meetingId);
	if (!existing) return false;
	await run(env.DB, 'DELETE FROM meeting_slides WHERE id = ? AND meeting_id = ?', slideId, meetingId);
	for (const k of [existing.media_key, existing.poster_key]) {
		if (k.startsWith(`meet-media/${meetingId}/`)) await env.FILES.delete(k).catch(() => {});
	}
	return true;
}

function safeHttpUrl(raw: string): string {
	const t = raw.trim();
	if (!t) return '';
	try {
		const u = new URL(t);
		return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().slice(0, 1000) : '';
	} catch {
		return '';
	}
}

function sanitizeMediaKey(meetingId: number, raw: string): string {
	const t = raw.trim();
	if (!t) return '';
	if (t.startsWith(`meet-media/${meetingId}/`) && /^[a-zA-Z0-9._/-]+$/.test(t) && !t.includes('..')) return t;
	return safeHttpUrl(t);
}

function isBlockedHost(hostname: string): boolean {
	const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
	if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
	if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
	return false;
}

/** Fetches a public article URL and extracts clean, dark-mode readable HTML so presenters can scroll natively inside the call. */
export async function fetchArticleSnapshot(rawUrl: string): Promise<{
	title: string;
	subtitle: string;
	source_label: string;
	source_url: string;
	body_html: string;
}> {
	const urlStr = safeHttpUrl(rawUrl);
	if (!urlStr) throw new Error('Enter a valid https:// article URL.');
	const u = new URL(urlStr);
	if (isBlockedHost(u.hostname)) throw new Error('Private or local addresses cannot be imported.');

	const res = await fetch(urlStr, {
		headers: {
			'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
			Accept: 'text/html,application/xhtml+xml'
		},
		redirect: 'follow'
	});
	if (!res.ok) throw new Error(`Could not fetch article (HTTP ${res.status}).`);
	const finalUrl = res.url || urlStr;
	if (isBlockedHost(new URL(finalUrl).hostname)) throw new Error('Redirected to blocked host.');
	const rawHtml = (await res.text()).slice(0, 1_500_000);

	const title =
		extractMeta(rawHtml, 'og:title') ||
		extractTagText(rawHtml, 'h1') ||
		extractTagText(rawHtml, 'title') ||
		u.hostname;
	const subtitle = extractMeta(rawHtml, 'og:description') || extractMeta(rawHtml, 'description') || '';
	const sourceLabel = extractMeta(rawHtml, 'og:site_name') || u.hostname.replace(/^www\./i, '');
	const ogImage = resolveUrl(extractMeta(rawHtml, 'og:image'), finalUrl);

	const mainMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(rawHtml) || /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(rawHtml) || /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(rawHtml);
	let chunk = mainMatch ? mainMatch[1] : rawHtml;
	// Strip chrome blocks before extracting readable content.
	chunk = chunk.replace(/<(script|style|noscript|nav|footer|aside|form|svg|button|iframe)\b[\s\S]*?<\/\1>/gi, '');
	// Resolve relative img/link URLs to absolute https URLs.
	chunk = chunk.replace(/\b(src|href)=["']([^"']+)["']/gi, (_, attr: string, val: string) => {
		const abs = resolveUrl(val, finalUrl);
		return abs ? `${attr}="${abs}"` : '';
	});

	let clean = sanitizeArticleHtml(chunk).replace(/\s{3,}/g, ' ').trim();
	if (ogImage && !clean.includes(ogImage)) {
		clean = `<figure><img src="${ogImage}" alt="${title.replace(/"/g, '&quot;')}" /></figure>\n${clean}`;
	}
	if (clean.replace(/<[^>]+>/g, '').trim().length < 40) {
		throw new Error('Could not extract readable text from that page — paste the article text instead.');
	}
	return {
		title: decodeEntities(title).slice(0, 220),
		subtitle: decodeEntities(subtitle).slice(0, 500),
		source_label: decodeEntities(sourceLabel).slice(0, 100),
		source_url: finalUrl.slice(0, 1000),
		body_html: clean.slice(0, 160_000)
	};
}

function decodeEntities(s: string): string {
	return s
		.replace(/&amp;/g, '&')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
		.replace(/\s+/g, ' ')
		.trim();
}

function extractMeta(html: string, name: string): string {
	const escName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const m =
		new RegExp(`<meta\\b[^>]*?(?:property|name)=["']${escName}["'][^>]*?content=["']([^"']+)["']`, 'i').exec(html) ||
		new RegExp(`<meta\\b[^>]*?content=["']([^"']+)["'][^>]*?(?:property|name)=["']${escName}["']`, 'i').exec(html);
	return m ? decodeEntities(m[1]) : '';
}

function extractTagText(html: string, tag: string): string {
	const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(html);
	return m ? decodeEntities(m[1].replace(/<[^>]+>/g, ' ')) : '';
}

function resolveUrl(val: string, base: string): string {
	if (!val || val.startsWith('data:') || val.startsWith('javascript:')) return '';
	try {
		const u = new URL(decodeEntities(val), base);
		return u.protocol === 'https:' ? u.toString() : '';
	} catch {
		return '';
	}
}

export async function saveSlideMedia(env: Pick<Env, 'FILES'>, meetingId: number, file: File): Promise<{ key: string; mediaType: string; size: number }> {
	const baseType = (file.type || '').split(';')[0].trim().toLowerCase();
	const ext = ALLOWED_MEDIA_EXT[baseType];
	if (!ext) throw new Error('Unsupported file type. Upload MP4, WebM, MOV, PNG, JPG, WebP, or GIF.');
	if (!file.size || file.size > MAX_MEDIA_BYTES) throw new Error('File must be between 1 B and 120 MB.');
	const key = `meet-media/${meetingId}/${crypto.randomUUID()}.${ext}`;
	await env.FILES.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: baseType } });
	return { key, mediaType: baseType, size: file.size };
}

/** Streams an R2 object with HTTP 206 Range support for smooth video/audio seeking in Chrome & Safari. */
export async function streamR2Object(
	bucket: R2Bucket,
	key: string,
	request: Request,
	opts?: { contentType?: string; downloadName?: string; cacheControl?: string }
): Promise<Response> {
	const rangeHeader = request.headers.get('range');
	if (rangeHeader) {
		const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
		if (m) {
			const head = await bucket.head(key);
			if (!head) return new Response('Not found', { status: 404 });
			const total = head.size;
			if (total === 0) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */0' } });
			let start = m[1] ? Number(m[1]) : 0;
			let end = m[2] ? Number(m[2]) : total - 1;
			if (!m[1] && m[2]) {
				const suffix = Number(m[2]);
				start = Math.max(0, total - suffix);
				end = total - 1;
			}
			if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
				return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
			}
			end = Math.min(end, total - 1);
			const length = end - start + 1;
			const obj = await bucket.get(key, { range: { offset: start, length } });
			if (!obj) return new Response('Not found', { status: 404 });
			const headers = mediaHeaders(opts?.contentType || obj.httpMetadata?.contentType || 'application/octet-stream', length, opts);
			headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
			return new Response(obj.body, { status: 206, headers });
		}
	}
	const obj = await bucket.get(key);
	if (!obj) return new Response('Not found', { status: 404 });
	const headers = mediaHeaders(opts?.contentType || obj.httpMetadata?.contentType || 'application/octet-stream', obj.size, opts);
	return new Response(obj.body, { status: 200, headers });
}

function mediaHeaders(contentType: string, length: number, opts?: { downloadName?: string; cacheControl?: string }): Headers {
	const headers = new Headers({
		'Content-Type': contentType,
		'Content-Length': String(length),
		'Accept-Ranges': 'bytes',
		'Cache-Control': opts?.cacheControl ?? 'private, max-age=3600',
		'X-Content-Type-Options': 'nosniff'
	});
	if (opts?.downloadName) {
		const encoded = encodeURIComponent(opts.downloadName).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
		headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`);
	}
	return headers;
}

// ---------- Multi-track ISO recording sessions in Cloudflare R2 ----------

export async function listRecordingSessions(db: D1Database, meetingId: number): Promise<RecordingSession[]> {
	const [sessions, tracks] = await Promise.all([
		all<Omit<RecordingSession, 'tracks'>>(db, 'SELECT * FROM meeting_recording_sessions WHERE meeting_id = ? ORDER BY started_at DESC', meetingId).catch(() => []),
		all<RecordingTrack>(db, 'SELECT * FROM meeting_recording_tracks WHERE meeting_id = ? ORDER BY kind ASC, created_at ASC', meetingId).catch(() => [])
	]);
	const bySession = new Map<string, RecordingTrack[]>();
	for (const t of tracks) {
		const list = bySession.get(t.session_id) ?? [];
		list.push(t);
		bySession.set(t.session_id, list);
	}
	return sessions.map((s) => ({ ...s, tracks: bySession.get(s.id) ?? [] }));
}

export async function startRecordingSession(
	db: D1Database,
	meetingId: number,
	starter: Viewer,
	title: string
): Promise<Omit<RecordingSession, 'tracks'>> {
	const id = crypto.randomUUID();
	const startedEpochMs = Date.now();
	const startedAt = new Date(startedEpochMs).toISOString();
	const cleanTitle = (title || 'Meeting recording').trim().slice(0, 200);
	await run(
		db,
		`INSERT INTO meeting_recording_sessions (id, meeting_id, title, status, started_by, starter_name, started_at, started_epoch_ms)
		 VALUES (?, ?, ?, 'recording', ?, ?, ?, ?)`,
		id, meetingId, cleanTitle, starter.id, starter.name, startedAt, startedEpochMs
	);
	return (await first<Omit<RecordingSession, 'tracks'>>(db, 'SELECT * FROM meeting_recording_sessions WHERE id = ?', id))!;
}

export async function finishRecordingSession(
	env: Pick<Env, 'DB' | 'FILES'>,
	meetingId: number,
	sessionId: string,
	input: { durationSec?: number; timeline?: RecordingTimelineEvent[] }
): Promise<RecordingSession | null> {
	const db = env.DB;
	const existing = await first<Omit<RecordingSession, 'tracks'>>(db, 'SELECT * FROM meeting_recording_sessions WHERE id = ? AND meeting_id = ?', sessionId, meetingId);
	if (!existing) return null;
	const endedAt = new Date().toISOString();
	const durationSec = typeof input.durationSec === 'number' && Number.isFinite(input.durationSec)
		? Math.max(0, Math.round(input.durationSec))
		: Math.max(0, Math.round((Date.now() - (existing.started_epoch_ms || Date.now())) / 1000));
	const timelineJson = Array.isArray(input.timeline) ? JSON.stringify(input.timeline.slice(0, 10_000)).slice(0, 400_000) : existing.timeline_json;

	// Crash-recovery: finalize any still-open multipart tracks that already uploaded parts to R2.
	const openTracks = await all<StoredTrackRow>(db, "SELECT * FROM meeting_recording_tracks WHERE session_id = ? AND meeting_id = ? AND status = 'recording'", sessionId, meetingId);
	for (const t of openTracks) {
		const parts = safeJsonArray<{ partNumber: number; etag: string }>(t.parts_json);
		if (parts.length && t.upload_id) {
			await completeRecordingTrack(env, meetingId, t.id, durationSec).catch(() => {});
		}
	}

	await run(
		db,
		`UPDATE meeting_recording_sessions SET status = 'ready', ended_at = ?, duration_sec = ?, timeline_json = ? WHERE id = ? AND meeting_id = ?`,
		endedAt, durationSec, timelineJson, sessionId, meetingId
	);
	const tracks = await all<RecordingTrack>(db, 'SELECT * FROM meeting_recording_tracks WHERE session_id = ? ORDER BY kind, created_at', sessionId);
	const updated = (await first<Omit<RecordingSession, 'tracks'>>(db, 'SELECT * FROM meeting_recording_sessions WHERE id = ?', sessionId))!;
	return { ...updated, tracks };
}

export async function startRecordingTrack(
	env: Pick<Env, 'DB' | 'FILES'>,
	meetingId: number,
	sessionId: string,
	input: {
		kind: string;
		label: string;
		peerId?: string;
		memberId?: number | null;
		mediaType?: string;
		width?: number;
		height?: number;
		offsetMs?: number;
	}
): Promise<{ trackId: string; r2Key: string; uploadId: string }> {
	const session = await first<{ id: string; status: string }>(env.DB, 'SELECT id, status FROM meeting_recording_sessions WHERE id = ? AND meeting_id = ?', sessionId, meetingId);
	if (!session) throw new Error('Recording session not found.');
	const kind = VALID_TRACK_KINDS.has(input.kind as RecordingTrackKind) ? (input.kind as RecordingTrackKind) : 'camera';
	const rawMime = (input.mediaType || 'video/webm').split(';')[0].trim().toLowerCase();
	const mediaType = rawMime.startsWith('video/') || rawMime.startsWith('audio/') ? rawMime : 'video/webm';
	const ext = mediaType.includes('mp4') ? (mediaType.startsWith('audio/') ? 'm4a' : 'mp4') : 'webm';
	const trackId = crypto.randomUUID();
	const r2Key = `meet-recordings/${meetingId}/${sessionId}/${kind}-${trackId}.${ext}`;
	let uploadId = '';
	if (typeof env.FILES.createMultipartUpload === 'function') {
		const mp = await env.FILES.createMultipartUpload(r2Key, { httpMetadata: { contentType: mediaType } });
		uploadId = mp.uploadId;
	}
	await run(
		env.DB,
		`INSERT INTO meeting_recording_tracks (id, session_id, meeting_id, kind, label, peer_id, member_id, r2_key, upload_id, media_type, width, height, offset_ms, status)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'recording')`,
		trackId,
		sessionId,
		meetingId,
		kind,
		(input.label || kind).trim().slice(0, 120),
		(input.peerId || '').slice(0, 80),
		input.memberId ?? null,
		r2Key,
		uploadId,
		mediaType,
		Math.max(0, Math.floor(input.width || 0)),
		Math.max(0, Math.floor(input.height || 0)),
		Math.max(0, Math.floor(input.offsetMs || 0))
	);
	return { trackId, r2Key, uploadId };
}

type StoredTrackRow = RecordingTrack & { upload_id: string; parts_json: string };

export async function uploadRecordingTrackPart(
	env: Pick<Env, 'DB' | 'FILES'>,
	meetingId: number,
	trackId: string,
	partNumber: number,
	bytes: ArrayBuffer
): Promise<{ partNumber: number; etag: string; size: number }> {
	const track = await first<StoredTrackRow>(env.DB, 'SELECT * FROM meeting_recording_tracks WHERE id = ? AND meeting_id = ?', trackId, meetingId);
	if (!track || !track.upload_id) throw new Error('Multipart recording track not found.');
	if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) throw new Error('Invalid part number.');
	const upload = env.FILES.resumeMultipartUpload(track.r2_key, track.upload_id);
	const uploaded = await upload.uploadPart(partNumber, bytes);
	const parts: Array<{ partNumber: number; etag: string }> = safeJsonArray(track.parts_json);
	const nextParts = [...parts.filter((p) => p.partNumber !== partNumber), { partNumber, etag: uploaded.etag }].sort((a, b) => a.partNumber - b.partNumber);
	await run(
		env.DB,
		'UPDATE meeting_recording_tracks SET parts_json = ?, size = size + ? WHERE id = ? AND meeting_id = ?',
		JSON.stringify(nextParts), bytes.byteLength, trackId, meetingId
	);
	return { partNumber, etag: uploaded.etag, size: bytes.byteLength };
}

export async function uploadRecordingTrackSingle(
	env: Pick<Env, 'DB' | 'FILES'>,
	meetingId: number,
	trackId: string,
	bytes: ArrayBuffer,
	durationSec: number
): Promise<RecordingTrack> {
	const track = await first<StoredTrackRow>(env.DB, 'SELECT * FROM meeting_recording_tracks WHERE id = ? AND meeting_id = ?', trackId, meetingId);
	if (!track) throw new Error('Recording track not found.');
	if (track.upload_id && typeof env.FILES.resumeMultipartUpload === 'function') {
		await env.FILES.resumeMultipartUpload(track.r2_key, track.upload_id).abort().catch(() => {});
	}
	await env.FILES.put(track.r2_key, bytes, { httpMetadata: { contentType: track.media_type } });
	await run(
		env.DB,
		`UPDATE meeting_recording_tracks SET status = 'ready', size = ?, duration_sec = ?, upload_id = '', completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		 WHERE id = ? AND meeting_id = ?`,
		bytes.byteLength, Math.max(0, Math.round(durationSec || 0)), trackId, meetingId
	);
	return (await first<RecordingTrack>(env.DB, 'SELECT * FROM meeting_recording_tracks WHERE id = ?', trackId))!;
}

export async function completeRecordingTrack(
	env: Pick<Env, 'DB' | 'FILES'>,
	meetingId: number,
	trackId: string,
	durationSec: number
): Promise<RecordingTrack> {
	const track = await first<StoredTrackRow>(env.DB, 'SELECT * FROM meeting_recording_tracks WHERE id = ? AND meeting_id = ?', trackId, meetingId);
	if (!track) throw new Error('Recording track not found.');
	const parts: Array<{ partNumber: number; etag: string }> = safeJsonArray(track.parts_json);
	if (!parts.length) {
		await run(env.DB, "UPDATE meeting_recording_tracks SET status = 'failed' WHERE id = ? AND meeting_id = ?", trackId, meetingId);
		throw new Error('No recording chunks were uploaded.');
	}
	const upload = env.FILES.resumeMultipartUpload(track.r2_key, track.upload_id);
	const obj = await upload.complete(parts);
	await run(
		env.DB,
		`UPDATE meeting_recording_tracks SET status = 'ready', size = ?, duration_sec = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		 WHERE id = ? AND meeting_id = ?`,
		obj.size || track.size, Math.max(0, Math.round(durationSec || 0)), trackId, meetingId
	);
	return (await first<RecordingTrack>(env.DB, 'SELECT * FROM meeting_recording_tracks WHERE id = ?', trackId))!;
}

export async function deleteRecordingSession(env: Pick<Env, 'DB' | 'FILES'>, meetingId: number, sessionId: string): Promise<boolean> {
	const session = await first<{ id: string }>(env.DB, 'SELECT id FROM meeting_recording_sessions WHERE id = ? AND meeting_id = ?', sessionId, meetingId);
	if (!session) return false;
	const tracks = await all<StoredTrackRow>(env.DB, 'SELECT * FROM meeting_recording_tracks WHERE session_id = ? AND meeting_id = ?', sessionId, meetingId);
	for (const t of tracks) {
		if (t.status === 'recording' && t.upload_id && typeof env.FILES.resumeMultipartUpload === 'function') {
			await env.FILES.resumeMultipartUpload(t.r2_key, t.upload_id).abort().catch(() => {});
		}
		await env.FILES.delete(t.r2_key).catch(() => {});
	}
	await run(env.DB, 'DELETE FROM meeting_recording_sessions WHERE id = ? AND meeting_id = ?', sessionId, meetingId);
	return true;
}

export async function buildRecordingManifest(db: D1Database, meeting: MeetingRow, sessionId: string, origin: string) {
	const session = await first<Omit<RecordingSession, 'tracks'>>(db, 'SELECT * FROM meeting_recording_sessions WHERE id = ? AND meeting_id = ?', sessionId, meeting.id);
	if (!session) return null;
	const [tracks, slides, rounds] = await Promise.all([
		all<RecordingTrack>(db, 'SELECT * FROM meeting_recording_tracks WHERE session_id = ? ORDER BY kind, created_at', sessionId),
		listSlides(db, meeting.id),
		all<{ id: number; kind: string; prompt: string; revealed: number; closed: number; created_at: string }>(
			db,
			'SELECT id, kind, prompt, revealed, closed, created_at FROM meeting_rounds WHERE meeting_id = ? ORDER BY id ASC',
			meeting.id
		).catch(() => [])
	]);
	let timeline: RecordingTimelineEvent[] = [];
	try { timeline = JSON.parse(session.timeline_json); } catch {}
	return {
		format: 'agenticaiuw-meet-iso-v1',
		styleHint: 'multi-cam-podcast',
		sessionId: session.id,
		meetingId: meeting.id,
		meetingTitle: meeting.title,
		agenda: meeting.agenda || '',
		rounds,
		title: session.title,
		status: session.status,
		startedBy: session.starter_name,
		startedAt: session.started_at,
		startedEpochMs: session.started_epoch_ms,
		endedAt: session.ended_at,
		durationSec: session.duration_sec,
		tracks: tracks.map((t) => ({
			id: t.id,
			kind: t.kind,
			label: t.label,
			peerId: t.peer_id,
			memberId: t.member_id,
			mediaType: t.media_type,
			width: t.width,
			height: t.height,
			offsetMs: t.offset_ms,
			durationSec: t.duration_sec,
			size: t.size,
			status: t.status,
			r2Key: t.r2_key,
			streamUrl: `${origin}/meet/${meeting.id}/recordings/tracks/${t.id}`,
			downloadUrl: `${origin}/meet/${meeting.id}/recordings/tracks/${t.id}?download=1`
		})),
		slides: slides.map((s, idx) => ({
			index: idx,
			id: s.id,
			kind: s.kind,
			title: s.title,
			sourceUrl: s.source_url,
			mediaKey: s.media_key
		})),
		timeline
	};
}

function safeJsonArray<T>(raw: string | null | undefined): T[] {
	if (!raw) return [];
	try {
		const v = JSON.parse(raw);
		return Array.isArray(v) ? (v as T[]) : [];
	} catch {
		return [];
	}
}
