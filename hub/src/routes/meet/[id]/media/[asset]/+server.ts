import { error } from '@sveltejs/kit';
import { loadMeetAccess, streamR2Object } from '$lib/server/meet-studio';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const asset = decodeURIComponent(params.asset);
	if (!/^[a-zA-Z0-9._-]+$/.test(asset) || asset.includes('..')) error(400, 'Invalid asset');
	const key = `meet-media/${access.meeting.id}/${asset}`;
	return streamR2Object(env.FILES, key, request, { cacheControl: 'private, max-age=86400' });
};
