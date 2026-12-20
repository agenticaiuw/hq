import { error, json } from '@sveltejs/kit';
import { first } from '$lib/server/db';
import {
	completeRecordingTrack,
	loadMeetAccess,
	streamR2Object,
	uploadRecordingTrackPart,
	uploadRecordingTrackSingle
} from '$lib/server/meet-studio';
import type { RecordingTrack } from '$lib/meet';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	if (!viewer) error(401, 'Sign in required');
	const access = await loadMeetAccess(env, viewer, params.id, null);
	if (!access) error(404, 'Not found');
	const track = await first<RecordingTrack>(
		env.DB,
		'SELECT * FROM meeting_recording_tracks WHERE id = ? AND meeting_id = ?',
		params.trackId, access.meeting.id
	);
	if (!track) error(404, 'Not found');
	const ext = track.r2_key.split('.').pop() || 'webm';
	const safeName = `${track.label || track.kind}`.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 60);
	const download = url.searchParams.get('download') === '1';
	return streamR2Object(env.FILES, track.r2_key, request, {
		contentType: track.media_type,
		downloadName: download ? `${safeName}-${track.kind}.${ext}` : undefined,
		cacheControl: 'private, max-age=3600'
	});
};

export const PUT: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const bytes = await request.arrayBuffer();
	if (!bytes.byteLength) return json({ error: 'Empty body' }, { status: 400 });
	try {
		if (url.searchParams.get('single') === '1') {
			const durationSec = Number(url.searchParams.get('duration') ?? '0') || 0;
			const track = await uploadRecordingTrackSingle(env, access.meeting.id, params.trackId, bytes, durationSec);
			return json({ ok: true, track });
		}
		const partNumber = Number(url.searchParams.get('part') ?? '0');
		const part = await uploadRecordingTrackPart(env, access.meeting.id, params.trackId, partNumber, bytes);
		return json({ ok: true, part });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Chunk upload failed' }, { status: 400 });
	}
};

export const POST: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const durationSec = Number(body?.durationSec ?? 0) || 0;
	try {
		const track = await completeRecordingTrack(env, access.meeting.id, params.trackId, durationSec);
		return json({ ok: true, track });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Could not complete recording track' }, { status: 400 });
	}
};
