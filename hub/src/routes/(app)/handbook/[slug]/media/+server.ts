import { error, json } from '@sveltejs/kit';
import { canEdit, canRead, pageBySlug } from '$lib/server/knowledge';
import { saveOwnerSlideMedia } from '$lib/server/slides';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ params, request, locals: { env, viewer } }) => {
	const page = await pageBySlug(env.DB, params.slug);
	if (!page || !canRead(viewer, page)) error(404, 'Not found');
	if (!(await canEdit(env.DB, viewer, page))) error(403, 'You do not have permission to upload slide media.');
	const fd = await request.formData().catch(() => null);
	const file = fd?.get('file');
	if (!(file instanceof File)) return json({ error: 'Attach a file.' }, { status: 400 });
	try {
		const saved = await saveOwnerSlideMedia(env, { kind: 'page', id: page.id }, file);
		return json({ ok: true, ...saved });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Upload failed' }, { status: 400 });
	}
};
