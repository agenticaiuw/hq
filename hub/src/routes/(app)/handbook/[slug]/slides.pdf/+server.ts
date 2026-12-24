import { error } from '@sveltejs/kit';
import { canRead, pageBySlug } from '$lib/server/knowledge';
import { pdfResponse, safePdfFilename, slideDeckPdf } from '$lib/server/pdf';
import { listOwnerSlides } from '$lib/server/slides';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const page = await pageBySlug(env.DB, params.slug);
	if (!page || page.doc_kind !== 'slides' || !canRead(viewer, page)) error(404, 'Not found');
	const slides = await listOwnerSlides(env.DB, { kind: 'page', id: page.id });
	const bytes = await slideDeckPdf({
		title: page.title,
		slides,
		files: env.FILES,
		hubUrl: `${env.APP_URL}/handbook/${encodeURIComponent(page.slug)}`
	});
	return pdfResponse(bytes, safePdfFilename(page.title, 'Slides'), url.searchParams.has('download'));
};
