import { all, first, meetingById, run } from './db.ts';
import { hmac, timingSafeEqualStr } from './auth.ts';
import { clubTime, isDate, isTime } from '../dates.ts';
import { canEditMeeting } from '../perm.ts';
import {
	createOwnerSlide,
	deleteOwnerSlide,
	fetchArticleSnapshot,
	listOwnerSlides,
	reorderOwnerSlides,
	saveOwnerSlideMedia,
	streamR2Object,
	updateOwnerSlide,
	type SlideInput
} from './slides.ts';
import type {
	MeetingSlide,
	RecordingSession,
	RecordingTimelineEvent,
	RecordingTrack,
	RecordingTrackKind
} from '../meet.ts';
import type { Env, MeetingRow, Viewer } from '../types.ts';

export { fetchArticleSnapshot, streamR2Object };

const VALID_TRACK_KINDS = new Set<RecordingTrackKind>(['camera', 'presentation', 'mix_audio', 'composite']);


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

export const listSlides = (db: D1Database, meetingId: number): Promise<MeetingSlide[]> =>
	listOwnerSlides(db, { kind: 'meeting', id: meetingId });

export const createSlide = (db: D1Database, meetingId: number, authorId: number | null, input: SlideInput): Promise<MeetingSlide> =>
	createOwnerSlide(db, { kind: 'meeting', id: meetingId }, authorId, input);

export const updateSlide = (db: D1Database, meetingId: number, slideId: string, patch: Omit<SlideInput, 'position'>): Promise<MeetingSlide | null> =>
	updateOwnerSlide(db, { kind: 'meeting', id: meetingId }, slideId, patch);

export const reorderSlides = (db: D1Database, meetingId: number, slideIds: string[]): Promise<void> =>
	reorderOwnerSlides(db, { kind: 'meeting', id: meetingId }, slideIds);

export const deleteSlide = (env: Pick<Env, 'DB' | 'FILES'>, meetingId: number, slideId: string): Promise<boolean> =>
	deleteOwnerSlide(env, { kind: 'meeting', id: meetingId }, slideId);

export const saveSlideMedia = (env: Pick<Env, 'FILES'>, meetingId: number, file: File): Promise<{ key: string; mediaType: string; size: number }> =>
	saveOwnerSlideMedia(env, { kind: 'meeting', id: meetingId }, file);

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
