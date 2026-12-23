import { error } from '@sveltejs/kit';
import { canRead, pageBySlug } from '$lib/server/knowledge';
import { slideMediaPrefix, streamR2Object } from '$lib/server/slides';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, request, locals: { env, viewer } }) => {
	const page = await pageBySlug(env.DB, params.slug);
	if (!page || !canRead(viewer, page)) error(404, 'Not found');
	const asset = params.asset;
	if (!asset || !/^[a-zA-Z0-9._-]+$/.test(asset) || asset.includes('..')) error(400, 'Invalid asset');
	const key = `${slideMediaPrefix({ kind: 'page', id: page.id })}${asset}`;
	return streamR2Object(env.FILES, key, request);
};
