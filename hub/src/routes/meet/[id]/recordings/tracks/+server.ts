import { error, json } from '@sveltejs/kit';
import { first } from '$lib/server/db';
import { loadMeetAccess, startRecordingTrack } from '$lib/server/meet-studio';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const sessionId = String(body?.sessionId ?? '').trim();
	if (!sessionId) return json({ error: 'Missing sessionId' }, { status: 400 });

	// Guests can only attach their own ISO camera track to an active host-started recording session.
	const activeSession = await first<{ status: string }>(
		env.DB,
		'SELECT status FROM meeting_recording_sessions WHERE id = ? AND meeting_id = ?',
		sessionId, access.meeting.id
	);
	if (!activeSession || activeSession.status !== 'recording') {
		return json({ error: 'Recording session is not active.' }, { status: 409 });
	}
	const kind = access.isGuest ? 'camera' : String(body?.kind ?? 'camera');
	try {
		const started = await startRecordingTrack(env, access.meeting.id, sessionId, {
			kind,
			label: String(body?.label ?? (viewer?.name || 'Participant')),
			peerId: String(body?.peerId ?? ''),
			memberId: viewer?.id ?? null,
			mediaType: String(body?.mediaType ?? 'video/webm'),
			width: Number(body?.width ?? 0) || 0,
			height: Number(body?.height ?? 0) || 0,
			offsetMs: Number(body?.offsetMs ?? 0) || 0
		});
		return json({ ok: true, ...started });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Could not start recording track' }, { status: 400 });
	}
};
