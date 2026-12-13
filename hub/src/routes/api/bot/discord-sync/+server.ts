import { error, json } from '@sveltejs/kit';
import { timingSafeEqualStr } from '$lib/server/auth';
import { ingestDiscordSync, type DiscordSyncPayload } from '$lib/server/archive';
import type { RequestHandler } from './$types';

export const POST: RequestHandler = async ({ request, locals: { env } }) => {
	const auth = request.headers.get('Authorization') ?? '';
	if (!env.BADGER_TOKEN || !timingSafeEqualStr(auth, `Bearer ${env.BADGER_TOKEN}`)) error(401, 'Not signed');
	const body = (await request.json().catch(() => null)) as DiscordSyncPayload | null;
	if (!body || typeof body !== 'object') error(400, 'Invalid JSON');
	const result = await ingestDiscordSync(env.DB, body);
	return json({ ok: true, ...result });
};
