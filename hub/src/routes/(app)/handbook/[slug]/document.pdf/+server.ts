import { error } from '@sveltejs/kit';
import { canRead, latestVersion, pageBySlug, valuesFromSections } from '$lib/server/knowledge';
import { handbookPagePdf, pdfResponse, safePdfFilename } from '$lib/server/pdf';
import { siteFeed } from '$lib/server/website';
import { hasLive } from '$lib/site';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const page = await pageBySlug(env.DB, params.slug);
	if (!page || page.doc_kind === 'slides' || !canRead(viewer, page)) error(404, 'Not found');
	const latest = await latestVersion(env.DB, page.id);
	const body = latest?.body ?? '';
	const live = hasLive(body) || page.team_id !== null ? valuesFromSections((await siteFeed(env.DB)).sections) : {};
	const bytes = await handbookPagePdf({
		title: page.title,
		area: page.area,
		audience: page.audience,
		body,
		live,
		teamId: page.team_id,
		zone: env.TIMEZONE || 'America/Chicago'
	});
	return pdfResponse(bytes, safePdfFilename(page.title, 'Document'), url.searchParams.has('download'));
};
