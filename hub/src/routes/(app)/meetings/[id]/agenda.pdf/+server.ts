import { error } from '@sveltejs/kit';
import { loadMeeting } from '$lib/server/meetings';
import { loadAndBuildMeetingAgendaPdf, pdfResponse } from '$lib/server/pdf';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const m = await loadMeeting(env, viewer, params.id);
	if (!m) error(404, 'Not found');
	const { bytes, filename } = await loadAndBuildMeetingAgendaPdf(env, m, viewer);
	return pdfResponse(bytes, filename, url.searchParams.has('download'));
};
