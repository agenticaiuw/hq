import { error, json } from '@sveltejs/kit';
import { run } from '$lib/server/db';
import { canManageMeetStudio, loadMeetAccess } from '$lib/server/meet-studio';
import type { MeetPoll, MeetPollKind } from '$lib/meet';
import type { RequestHandler } from './$types';

const noStore = { headers: { 'cache-control': 'no-store' } };

async function readRoomLive(env: App.Locals['env'], meetingId: number): Promise<{ agenda: string | null; polls: MeetPoll[] }> {
	if (!env.MEETING_ROOMS) return { agenda: null, polls: [] };
	const stub = env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${meetingId}`));
	const res = await stub.fetch(`https://meeting-room/meeting-${meetingId}/presence`).catch(() => null);
	if (!res || !res.ok) return { agenda: null, polls: [] };
	const data = (await res.json().catch(() => ({}))) as { agenda?: string | null; polls?: MeetPoll[] };
	return {
		agenda: typeof data.agenda === 'string' ? data.agenda : null,
		polls: Array.isArray(data.polls) ? data.polls : []
	};
}

async function writeRoomLive(env: App.Locals['env'], meetingId: number, patch: { agenda?: string; polls?: MeetPoll[] }) {
	if (!env.MEETING_ROOMS) return;
	const stub = env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${meetingId}`));
	await stub
		.fetch(`https://meeting-room/meeting-${meetingId}/live-state`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(patch)
		})
		.catch(() => {});
}

export const GET: RequestHandler = async ({ params, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const room = await readRoomLive(env, access.meeting.id);
	return json({ agenda: room.agenda ?? access.meeting.agenda ?? '', polls: room.polls }, noStore);
};

export const POST: RequestHandler = async ({ params, request, url, locals: { env, viewer } }) => {
	const access = await loadMeetAccess(env, viewer ?? null, params.id, url.searchParams.get('k'));
	if (!access) error(404, 'Not found');
	const m = access.meeting;
	const canManage = canManageMeetStudio(viewer ?? null, m);
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const action = typeof body?.action === 'string' ? body.action : '';

	if (action === 'save_agenda') {
		if (!canManage) error(403, 'Only hosts can edit the meeting agenda.');
		const agenda = String(body?.agenda ?? '').slice(0, 60_000);
		await run(env.DB, 'UPDATE meetings SET agenda = ?, updated_at = strftime(\'%Y-%m-%dT%H:%M:%fZ\', \'now\') WHERE id = ?', agenda, m.id);
		await writeRoomLive(env, m.id, { agenda });
		return json({ ok: true, agenda }, noStore);
	}

	const room = await readRoomLive(env, m.id);
	let polls = [...room.polls];

	if (action === 'poll_create') {
		if (!canManage) error(403, 'Only hosts can start votes or questions.');
		const rawKind = String(body?.kind ?? 'vote');
		const kind: MeetPollKind = rawKind === 'poll' || rawKind === 'question' ? rawKind : 'vote';
		const prompt = String(body?.prompt ?? '').trim().slice(0, 300);
		if (!prompt) return json({ error: 'Enter a prompt.' }, { status: 400 });
		let options: string[] = [];
		if (kind === 'vote') {
			options = ['up', 'sideways', 'down'];
		} else if (kind === 'poll') {
			options = (Array.isArray(body?.options) ? body.options : String(body?.options ?? '').split('\n'))
				.map((o) => String(o).trim().slice(0, 120))
				.filter(Boolean)
				.slice(0, 8);
			if (options.length < 2) options = ['Yes', 'No'];
		}
		let d1RoundId: number | null = null;
		if (kind === 'vote' || kind === 'question') {
			try {
				const dbKind = kind === 'question' ? 'input' : 'vote';
				const ins = await env.DB.prepare('INSERT INTO meeting_rounds (meeting_id, kind, prompt, created_by) VALUES (?, ?, ?, ?)')
					.bind(m.id, dbKind, prompt, viewer?.id ?? null)
					.run();
				d1RoundId = Number(ins.meta.last_row_id) || null;
				if (d1RoundId) {
					await run(
						env.DB,
						'INSERT INTO meeting_live_state (meeting_id, active_round_id) VALUES (?, ?) ON CONFLICT(meeting_id) DO UPDATE SET active_round_id = excluded.active_round_id, updated_at = strftime(\'%Y-%m-%dT%H:%M:%fZ\', \'now\')',
						m.id,
						d1RoundId
					);
				}
			} catch {}
		}
		const poll: MeetPoll = {
			id: crypto.randomUUID(),
			d1RoundId,
			kind,
			prompt,
			options,
			status: 'open',
			createdBy: viewer?.name ?? 'Host',
			createdAt: new Date().toISOString(),
			responses: {}
		};
		polls = [poll, ...polls].slice(0, 40);
		await writeRoomLive(env, m.id, { polls });
		return json({ ok: true, poll, polls }, noStore);
	}

	if (action === 'poll_respond') {
		const pollId = String(body?.pollId ?? '');
		const idx = polls.findIndex((p) => p.id === pollId);
		if (idx === -1) return json({ error: 'Poll not found' }, { status: 404 });
		const poll = polls[idx];
		if (poll.status === 'closed') return json({ error: 'Voting is closed.' }, { status: 400 });
		const guestName = String(body?.name ?? '').trim().slice(0, 60);
		const voterKey = viewer ? `m:${viewer.id}` : `g:${String(body?.peerId ?? guestName ?? 'guest').slice(0, 60)}`;
		const voterName = viewer ? viewer.name : (guestName || 'Guest');
		const choice = String(body?.choice ?? '').trim().slice(0, 140);
		const text = String(body?.text ?? '').trim().slice(0, 500);
		if (poll.kind === 'question') {
			if (!text) return json({ error: 'Write an answer first.' }, { status: 400 });
		} else {
			if (!choice || !poll.options.includes(choice)) return json({ error: 'Pick a valid option.' }, { status: 400 });
		}
		const existing = poll.responses[voterKey];
		poll.responses = {
			...poll.responses,
			[voterKey]: {
				voterKey,
				name: voterName,
				choice: poll.kind === 'question' ? '' : choice,
				text: poll.kind === 'question' ? text : '',
				upvotes: existing?.upvotes ?? [],
				updatedAt: new Date().toISOString()
			}
		};
		polls[idx] = { ...poll };
		if (viewer && poll.d1RoundId) {
			try {
				const dbVote = poll.kind === 'vote' && (choice === 'up' || choice === 'sideways' || choice === 'down') ? choice : '';
				const dbBody = poll.kind === 'question' ? text : '';
				await run(
					env.DB,
					'INSERT INTO meeting_round_entries (round_id, member_id, vote, body) VALUES (?, ?, ?, ?) ON CONFLICT(round_id, member_id) DO UPDATE SET vote = excluded.vote, body = excluded.body, updated_at = strftime(\'%Y-%m-%dT%H:%M:%fZ\', \'now\')',
					poll.d1RoundId,
					viewer.id,
					dbVote,
					dbBody
				);
			} catch {}
		}
		await writeRoomLive(env, m.id, { polls });
		return json({ ok: true, poll: polls[idx], polls }, noStore);
	}

	if (action === 'poll_upvote') {
		const pollId = String(body?.pollId ?? '');
		const targetKey = String(body?.targetKey ?? '');
		const idx = polls.findIndex((p) => p.id === pollId);
		if (idx === -1) return json({ error: 'Poll not found' }, { status: 404 });
		const poll = polls[idx];
		const entry = poll.responses[targetKey];
		if (!entry) return json({ error: 'Response not found' }, { status: 404 });
		const me = viewer ? `m:${viewer.id}` : `g:${String(body?.peerId ?? body?.name ?? 'guest').slice(0, 60)}`;
		const cur = new Set(entry.upvotes ?? []);
		if (cur.has(me)) cur.delete(me);
		else cur.add(me);
		poll.responses = { ...poll.responses, [targetKey]: { ...entry, upvotes: [...cur] } };
		polls[idx] = { ...poll };
		await writeRoomLive(env, m.id, { polls });
		return json({ ok: true, poll: polls[idx], polls }, noStore);
	}

	if (action === 'poll_reveal' || action === 'poll_close' || action === 'poll_delete') {
		if (!canManage) error(403, 'Only hosts can manage votes.');
		const pollId = String(body?.pollId ?? '');
		const idx = polls.findIndex((p) => p.id === pollId);
		if (idx === -1) return json({ error: 'Poll not found' }, { status: 404 });
		const poll = polls[idx];
		if (action === 'poll_delete') {
			polls.splice(idx, 1);
			if (poll.d1RoundId) await run(env.DB, 'DELETE FROM meeting_rounds WHERE id = ? AND meeting_id = ?', poll.d1RoundId, m.id).catch(() => {});
		} else if (action === 'poll_reveal') {
			polls[idx] = { ...poll, status: 'revealed' };
			if (poll.d1RoundId) await run(env.DB, 'UPDATE meeting_rounds SET revealed = 1 WHERE id = ? AND meeting_id = ?', poll.d1RoundId, m.id).catch(() => {});
		} else if (action === 'poll_close') {
			polls[idx] = { ...poll, status: 'closed' };
			if (poll.d1RoundId) await run(env.DB, 'UPDATE meeting_rounds SET revealed = 1, closed = 1 WHERE id = ? AND meeting_id = ?', poll.d1RoundId, m.id).catch(() => {});
		}
		await writeRoomLive(env, m.id, { polls });
		return json({ ok: true, polls }, noStore);
	}

	return json({ error: 'Unknown action' }, { status: 400 });
};
