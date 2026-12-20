import { error, json } from '@sveltejs/kit';
import { canManageMeetStudio, loadMeetAccess, saveSlideMedia } from '$lib/server/meet-studio';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const canContribute = canManageMeetStudio(viewer ?? null, access.meeting) || access.meeting.kind === 'event' || !!viewer;
	if (!canContribute) error(403, 'Not allowed to upload slide media.');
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
