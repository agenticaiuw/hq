import { error, json } from '@sveltejs/kit';
import { canManageMeetStudio, loadMeetAccess, meetJoinWindow } from '$lib/server/meet-studio';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const { meeting: m, isGuest } = access;
	if (!env.MEETING_ROOMS) {
		return request.headers.get('upgrade')?.toLowerCase() === 'websocket'
			? new Response('Video calls require MEETING_ROOMS.', { status: 503 })
			: json({ count: 0, peers: [] });
	}
	const stub = env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${m.id}`));
	if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
		const origin = request.headers.get('origin');
		if (origin && origin !== url.origin) return new Response('Cross-origin WebSocket refused.', { status: 403 });
		const win = meetJoinWindow(m, env.TIMEZONE || 'America/Chicago');
		if (!canManageMeetStudio(viewer ?? null, m) && !win.isOpen) {
			return json({ error: 'Room opens 5 minutes before the meeting starts.', opensAtMs: win.opensAtMs }, { status: 403 });
		}
		const doUrl = new URL(url.toString());
		doUrl.pathname = `/meeting-${m.id}/ws`;
		const headers = new Headers(request.headers);
		const guestName = (url.searchParams.get('name') ?? '').trim().slice(0, 60);
		if (isGuest && guestName.length < 2) return json({ error: 'Please enter your name before joining.' }, { status: 400 });
		headers.set('x-member-id', isGuest ? '0' : String(viewer!.id));
		headers.set('x-member-name', isGuest ? guestName : viewer!.name);
		headers.set('x-meeting-id', String(m.id));
		return stub.fetch(new Request(doUrl.toString(), { method: 'GET', headers }));
	}
	const res = await stub.fetch(`https://meeting-room/meeting-${m.id}/presence`);
	return res.ok
		? new Response(res.body, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
		: json({ count: 0, peers: [] });
};
