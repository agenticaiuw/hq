import { handbookPdf } from '$lib/server/handbook-pdf';
import { valuesFromSections } from '$lib/server/knowledge';
import { siteFeed } from '$lib/server/website';
import { isExec } from '$lib/perm';
import type { RequestHandler } from './$types';

/** The whole knowledge base as one PDF, generated from the database on every download. */
export const GET: RequestHandler = async ({ url, locals: { env, viewer: v } }) => {
	const feed = await siteFeed(env.DB);
	const live = valuesFromSections(feed.sections);
	const clubName = String(feed.sections.club?.name ?? '').trim() || 'Agentic AI UW';
	const bytes = await handbookPdf(env.DB, { exec: isExec(v), clubName, zone: env.TIMEZONE, live, sections: feed.sections });
	const filename = `${clubName.replace(/[^A-Za-z0-9]+/g, '-')}-Handbook.pdf`;
	return new Response(bytes as BodyInit, {
		headers: {
			'Content-Type': 'application/pdf',
			'Content-Disposition': `${url.searchParams.has('download') ? 'attachment' : 'inline'}; filename="${filename}"`,
			'Cache-Control': 'no-store'
		}
	});
};
