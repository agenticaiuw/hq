import { json, redirect } from '@sveltejs/kit';
import { badgerDiscordMember, bearerViewer } from '$lib/server/auth';
import { loadViewer } from '$lib/server/db';
import { createMcpDispatch, handleMcpMessage, type JsonRpcRequest } from '$lib/server/mcp';
import type { RequestHandler } from './$types';

const CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'POST, OPTIONS',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, X-Badger-Discord-Id, X-Badger-Discord-Username'
};

export const OPTIONS: RequestHandler = () => new Response(null, { status: 204, headers: CORS });

/**
 * Stateless Streamable HTTP MCP endpoint. Clients expecting an SSE stream get 405 per spec;
 * browsers opening /mcp directly are guided to /connect.
 */
export const GET: RequestHandler = ({ request }) => {
	if (request.headers.get('Accept')?.includes('text/event-stream')) {
		return new Response('SSE stream not offered; send JSON-RPC POST requests to /mcp.', {
			status: 405,
			headers: { ...CORS, Allow: 'POST, OPTIONS' }
		});
	}
	redirect(302, '/connect');
};

export const POST: RequestHandler = async (event) => {
	const badger = await badgerDiscordMember(event.locals.env, event.request);
	if (badger.isBadger && !badger.member) {
		const who = badger.username ? `@${badger.username}` : badger.discordId || 'this Discord account';
		return json(
			{
				jsonrpc: '2.0',
				id: null,
				error: {
					code: -32001,
					message: `No active Hub account matches ${who}. Add your Discord username on your Hub profile (https://hub.agenticaiuw.com) to use Hub actions from Discord.`
				}
			},
			{ status: 403, headers: CORS }
		);
	}
	const viewer = badger.isBadger ? (badger.member ? await loadViewer(event.locals.env.DB, badger.member) : null) : await bearerViewer(event);
	if (!viewer) {
		return json(
			{ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized. Pass Authorization: Bearer <token>.' } },
			{ status: 401, headers: { ...CORS, 'WWW-Authenticate': 'Bearer realm="Agentic AI UW Hub"' } }
		);
	}
	let payload: unknown;
	try {
		payload = await event.request.json();
	} catch {
		return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON.' } }, { status: 400, headers: CORS });
	}
	const authHeader = event.request.headers.get('Authorization') ?? '';
	const forwardHeaders: Record<string, string> = { Authorization: authHeader, Accept: 'application/json' };
	if (badger.isBadger) {
		if (badger.discordId) forwardHeaders['X-Badger-Discord-Id'] = badger.discordId;
		if (badger.username) forwardHeaders['X-Badger-Discord-Username'] = badger.username;
	}
	const dispatch = createMcpDispatch(event, forwardHeaders);

	if (Array.isArray(payload)) {
		const responses = (await Promise.all(payload.map((m) => handleMcpMessage(event.locals.env, viewer, m as JsonRpcRequest, dispatch)))).filter(Boolean);
		if (!responses.length) return new Response(null, { status: 202, headers: CORS });
		return json(responses, { headers: CORS });
	}
	const response = await handleMcpMessage(event.locals.env, viewer, payload as JsonRpcRequest, dispatch);
	if (!response) return new Response(null, { status: 202, headers: CORS });
	return json(response, { headers: CORS });
};
