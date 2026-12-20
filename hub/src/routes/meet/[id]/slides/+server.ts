import { error, json } from '@sveltejs/kit';
import {
	canManageMeetStudio,
	createSlide,
	deleteSlide,
	fetchArticleSnapshot,
	listSlides,
	loadMeetAccess,
	reorderSlides,
	updateSlide
} from '$lib/server/meet-studio';
import type { RequestHandler } from './$types';

async function notifyDeckReload(env: App.Locals['env'], meetingId: number) {
	if (!env.MEETING_ROOMS) return;
	await env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${meetingId}`))
		.fetch(`https://meeting-room/meeting-${meetingId}/live-state`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ deckReload: true })
		})
		.catch(() => {});
}

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const slides = await listSlides(env.DB, access.meeting.id);
	return json({ slides }, { headers: { 'cache-control': 'no-store' } });
};

export const POST: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const canManage = canManageMeetStudio(viewer ?? null, access.meeting);
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const action = typeof body?.action === 'string' ? body.action : 'create';
	const canContribute = canManage || access.meeting.kind === 'event' || !!viewer;
	if ((action === 'create' || action === 'fetch_article') && !canContribute) {
		error(403, 'Not allowed to add slides.');
	}
	if ((action === 'update' || action === 'reorder' || action === 'delete') && !canManage) {
		error(403, 'Only meeting hosts, leads, or execs can edit or remove slides.');
	}
	try {
		if (action === 'fetch_article') {
			const snap = await fetchArticleSnapshot(String(body?.url ?? ''));
			return json({ ok: true, article: snap });
		}
		if (action === 'create') {
			const slide = await createSlide(env.DB, access.meeting.id, viewer?.id ?? null, {
				kind: typeof body?.kind === 'string' ? body.kind : 'article',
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
			const slides = await listSlides(env.DB, access.meeting.id);
			await notifyDeckReload(env, access.meeting.id);
			return json({ ok: true, slide, slides });
		}
		if (action === 'update') {
			const slideId = String(body?.id ?? '');
			const slide = await updateSlide(env.DB, access.meeting.id, slideId, {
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
			const slides = await listSlides(env.DB, access.meeting.id);
			await notifyDeckReload(env, access.meeting.id);
			return json({ ok: true, slide, slides });
		}
		if (action === 'reorder') {
			const order = Array.isArray(body?.order) ? body.order.map(String) : [];
			await reorderSlides(env.DB, access.meeting.id, order);
			const slides = await listSlides(env.DB, access.meeting.id);
			await notifyDeckReload(env, access.meeting.id);
			return json({ ok: true, slides });
		}
		if (action === 'delete') {
			const ok = await deleteSlide(env, access.meeting.id, String(body?.id ?? ''));
			if (!ok) return json({ error: 'Slide not found' }, { status: 404 });
			const slides = await listSlides(env.DB, access.meeting.id);
			await notifyDeckReload(env, access.meeting.id);
			return json({ ok: true, slides });
		}
		return json({ error: 'Unknown action' }, { status: 400 });
	} catch (e) {
		return json({ error: e instanceof Error ? e.message : 'Slide action failed' }, { status: 400 });
	}
};
