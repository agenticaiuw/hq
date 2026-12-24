import { error } from '@sveltejs/kit';
import { listSlides, loadMeetAccess } from '$lib/server/meet-studio';
import { pdfResponse, safePdfFilename, slideDeckPdf } from '$lib/server/pdf';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const m = access.meeting;
	const slides = await listSlides(env.DB, m.id);
	const bytes = await slideDeckPdf({
		title: m.title,
		subtitle: m.date || undefined,
		slides,
		files: env.FILES,
		hubUrl: `${env.APP_URL}/meet/${m.id}`
	});
	const suffix = m.date ? `${m.date}-Slides` : 'Slides';
	return pdfResponse(bytes, safePdfFilename(m.title, suffix), url.searchParams.has('download'));
};
