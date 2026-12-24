import { error } from '@sveltejs/kit';
import { loadMeeting } from '$lib/server/meetings';
import { listSlides } from '$lib/server/meet-studio';
import { pdfResponse, safePdfFilename, slideDeckPdf } from '$lib/server/pdf';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const m = await loadMeeting(env, viewer, params.id);
	if (!m) error(404, 'Not found');
	const slides = await listSlides(env.DB, m.id);
	const bytes = await slideDeckPdf({
		title: m.title,
		subtitle: m.date || undefined,
		slides,
		files: env.FILES,
		hubUrl: `${env.APP_URL}/meetings/${m.id}?view=slides`
	});
	const suffix = m.date ? `${m.date}-Slides` : 'Slides';
	return pdfResponse(bytes, safePdfFilename(m.title, suffix), url.searchParams.has('download'));
};
