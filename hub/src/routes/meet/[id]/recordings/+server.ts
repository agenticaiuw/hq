import { error, json } from '@sveltejs/kit';
import {
	canManageMeetStudio,
	deleteRecordingSession,
	finishRecordingSession,
	listRecordingSessions,
	loadMeetAccess,
	startRecordingSession
} from '$lib/server/meet-studio';
import type { RecordingTimelineEvent } from '$lib/meet';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals: { env, viewer } }) => {
	if (!viewer) error(401, 'Sign in required');
	const access = await loadMeetAccess(env, viewer, params.id, null);
	if (!access) error(404, 'Not found');
	const sessions = await listRecordingSessions(env.DB, access.meeting.id);
	return json({ sessions }, { headers: { 'cache-control': 'no-store' } });
};

export const POST: RequestHandler = async ({ params, request, locals: { env, viewer } }) => {
	if (!viewer) error(401, 'Sign in required');
	const access = await loadMeetAccess(env, viewer, params.id, null);
	if (!access) error(404, 'Not found');
	if (!canManageMeetStudio(viewer, access.meeting)) error(403, 'Only hosts, leads, or execs can record meetings.');
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const action = typeof body?.action === 'string' ? body.action : '';
	try {
		if (action === 'start') {
			const title = typeof body?.title === 'string' && body.title.trim() ? body.title : `${access.meeting.title} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;
			const session = await startRecordingSession(env.DB, access.meeting.id, viewer, title);
			return json({ ok: true, session });
		}
		if (action === 'finish') {
			const sessionId = String(body?.sessionId ?? '');
			const session = await finishRecordingSession(env, access.meeting.id, sessionId, {
				durationSec: typeof body?.durationSec === 'number' ? body.durationSec : undefined,
				timeline: Array.isArray(body?.timeline) ? (body.timeline as RecordingTimelineEvent[]) : undefined
			});
			if (!session) return json({ error: 'Session not found' }, { status: 404 });
			const sessions = await listRecordingSessions(env.DB, access.meeting.id);
			return json({ ok: true, session, sessions });
		}
		if (action === 'delete') {
			const ok = await deleteRecordingSession(env, access.meeting.id, String(body?.sessionId ?? ''));
			if (!ok) return json({ error: 'Session not found' }, { status: 404 });
			const sessions = await listRecordingSessions(env.DB, access.meeting.id);
			return json({ ok: true, sessions });
		}
		return json({ error: 'Unknown action' }, { status: 400 });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Recording action failed' }, { status: 400 });
	}
};
