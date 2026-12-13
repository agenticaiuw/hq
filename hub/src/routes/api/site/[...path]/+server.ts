import { error, json } from '@sveltejs/kit';
import { first } from '$lib/server/db';
import { siteFeed } from '$lib/server/website';
import type { RequestHandler } from './$types';

const KEY_RE = /^[a-z0-9-]{8,80}$/i;
const SAFE_RASTER_RE = /^image\/(jpeg|png|gif|webp|avif)$/i;

export const GET: RequestHandler = async ({ params, url, locals: { env } }) => {
	const path = params.path ?? '';
	if (!path) return json(await siteFeed(env.DB, env.APP_URL || url.origin), { headers: { 'Access-Control-Allow-Origin': '*' } });
	const m = /^photo\/([^/]+)$/.exec(path);
	if (!m) error(404, 'Not found');
	const key = decodeURIComponent(m[1]).trim();
	if (!KEY_RE.test(key)) error(404, 'Not found');
	const row = await first<{ media_type: string }>(env.DB, `SELECT media_type FROM club_files WHERE key = ? AND removed_at = '' AND show_on_website = 1 AND media_type LIKE 'image/%'`, key).catch(() => null);
	if (!row || !SAFE_RASTER_RE.test(row.media_type)) error(404, 'Not found');
	const obj = await env.FILES.get(key);
	if (!obj) error(404, 'Not found');
	return new Response(obj.body, {
		headers: { 'Content-Type': row.media_type, 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" }
	});
};
