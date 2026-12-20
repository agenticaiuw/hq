import { error, json } from '@sveltejs/kit';
import { buildRecordingManifest, loadMeetAccess } from '$lib/server/meet-studio';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	if (!viewer) error(401, 'Sign in required');
	const access = await loadMeetAccess(env, viewer, params.id, null);
	if (!access) error(404, 'Not found');
	const manifest = await buildRecordingManifest(env.DB, access.meeting, params.sessionId, url.origin);
	if (!manifest) error(404, 'Recording session not found');
	const headers: Record<string, string> = { 'cache-control': 'no-store' };
	if (url.searchParams.get('download') === '1') {
		headers['content-disposition'] = `attachment; filename="meeting-${access.meeting.id}-recording-manifest.json"`;
	}
	return json(manifest, { headers });
};
