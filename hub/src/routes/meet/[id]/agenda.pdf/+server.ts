import { error } from '@sveltejs/kit';
import { loadMeetAccess } from '$lib/server/meet-studio';
import { loadAndBuildMeetingAgendaPdf, pdfResponse } from '$lib/server/pdf';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const { bytes, filename } = await loadAndBuildMeetingAgendaPdf(env, access.meeting, access.isGuest ? null : (viewer ?? null));
	return pdfResponse(bytes, filename, url.searchParams.has('download'));
};
