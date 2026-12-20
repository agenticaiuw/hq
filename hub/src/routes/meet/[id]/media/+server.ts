import { error, json } from '@sveltejs/kit';
import { canManageMeetStudio, loadMeetAccess, saveSlideMedia } from '$lib/server/meet-studio';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals: { env, viewer } }) => {
	if (!viewer) error(401, 'Sign in required');
	const access = await loadMeetAccess(env, viewer, params.id, null);
	if (!access) error(404, 'Not found');
	if (!canManageMeetStudio(viewer, access.meeting)) error(403, 'Only hosts, leads, or execs can upload slide media.');
	const fd = await request.formData().catch(() => null);
	const file = fd?.get('file');
	if (!(file instanceof File)) return json({ error: 'Missing file' }, { status: 400 });
	try {
		const saved = await saveSlideMedia(env, access.meeting.id, file);
		const asset = saved.key.split('/').pop() ?? saved.key;
		return json({ ok: true, ...saved, url: `/meet/${access.meeting.id}/media/${encodeURIComponent(asset)}` });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Upload failed' }, { status: 400 });
	}
};
