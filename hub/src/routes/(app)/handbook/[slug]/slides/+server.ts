import { error, json } from '@sveltejs/kit';
import { canEdit, canRead, pageBySlug } from '$lib/server/knowledge';
import {
	createOwnerSlide,
	deleteOwnerSlide,
	fetchArticleSnapshot,
	listOwnerSlides,
	reorderOwnerSlides,
	updateOwnerSlide
} from '$lib/server/slides';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals: { env, viewer } }) => {
	const page = await pageBySlug(env.DB, params.slug);
	if (!page || !canRead(viewer, page)) error(404, 'Not found');
	const slides = await listOwnerSlides(env.DB, { kind: 'page', id: page.id });
	return json({ slides }, { headers: { 'cache-control': 'no-store' } });
};

export const POST: RequestHandler = async ({ params, request, locals: { env, viewer } }) => {
	const page = await pageBySlug(env.DB, params.slug);
	if (!page || !canRead(viewer, page)) error(404, 'Not found');
	if (!(await canEdit(env.DB, viewer, page))) error(403, 'You do not have permission to edit these slides.');

	const owner = { kind: 'page' as const, id: page.id };
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const action = typeof body?.action === 'string' ? body.action : 'create';

	try {
		if (action === 'fetch_article') {
			const article = await fetchArticleSnapshot(String(body?.url ?? ''));
			return json({ ok: true, article });
		}
		if (action === 'create') {
			const slide = await createOwnerSlide(env.DB, owner, viewer.id, {
				kind: typeof body?.kind === 'string' ? body.kind : 'title',
				title: typeof body?.title === 'string' ? body.title : '',
				subtitle: typeof body?.subtitle === 'string' ? body.subtitle : '',
				body_html: typeof body?.body_html === 'string' ? body.body_html : '',
				source_url: typeof body?.source_url === 'string' ? body.source_url : '',
				source_label: typeof body?.source_label === 'string' ? body.source_label : '',
				media_key: typeof body?.media_key === 'string' ? body.media_key : '',
				media_type: typeof body?.media_type === 'string' ? body.media_type : '',
				poster_key: typeof body?.poster_key === 'string' ? body.poster_key : '',
				meta: body?.meta && typeof body.meta === 'object' ? (body.meta as Record<string, unknown>) : undefined
			});
			const slides = await listOwnerSlides(env.DB, owner);
			return json({ ok: true, slide, slides });
		}
		if (action === 'update') {
			const slideId = String(body?.id ?? '');
			const slide = await updateOwnerSlide(env.DB, owner, slideId, {
				kind: typeof body?.kind === 'string' ? body.kind : undefined,
				title: typeof body?.title === 'string' ? body.title : undefined,
				subtitle: typeof body?.subtitle === 'string' ? body.subtitle : undefined,
				body_html: typeof body?.body_html === 'string' ? body.body_html : undefined,
				source_url: typeof body?.source_url === 'string' ? body.source_url : undefined,
				source_label: typeof body?.source_label === 'string' ? body.source_label : undefined,
				media_key: typeof body?.media_key === 'string' ? body.media_key : undefined,
				media_type: typeof body?.media_type === 'string' ? body.media_type : undefined,
				poster_key: typeof body?.poster_key === 'string' ? body.poster_key : undefined,
				meta: body?.meta && typeof body.meta === 'object' ? (body.meta as Record<string, unknown>) : undefined
			});
			if (!slide) return json({ error: 'Slide not found' }, { status: 404 });
			const slides = await listOwnerSlides(env.DB, owner);
			return json({ ok: true, slide, slides });
		}
		if (action === 'reorder') {
			const order = Array.isArray(body?.order) ? body.order.map(String) : [];
			await reorderOwnerSlides(env.DB, owner, order);
			const slides = await listOwnerSlides(env.DB, owner);
			return json({ ok: true, slides });
		}
		if (action === 'delete') {
			const ok = await deleteOwnerSlide(env, owner, String(body?.id ?? ''));
			if (!ok) return json({ error: 'Slide not found' }, { status: 404 });
			const slides = await listOwnerSlides(env.DB, owner);
			return json({ ok: true, slides });
		}
		return json({ error: 'Unknown action' }, { status: 400 });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Slide action failed' }, { status: 400 });
	}
};
