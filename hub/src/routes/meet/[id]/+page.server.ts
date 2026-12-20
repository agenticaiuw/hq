import { error } from '@sveltejs/kit';
import {
	canManageMeetStudio,
	listRecordingSessions,
	listSlides,
	loadMeetAccess,
	meetGuestToken,
	meetJoinWindow
} from '$lib/server/meet-studio';
import { EMPTY_DECK_STATE, EMPTY_RECORDING_STATE, type CallPeerSummary, type DeckSyncState, type MeetPoll, type RecordingSyncState } from '$lib/meet';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, url, locals: { env, viewer } }) => {
	const guestToken = url.searchParams.get('k');
	const access = await loadMeetAccess(env, viewer ?? null, params.id, guestToken);
	if (!access) error(404, 'Meeting not found');
	const { meeting: m, isGuest } = access;
	const canManage = canManageMeetStudio(viewer ?? null, m);
	const serverNowMs = Date.now();
	const timeZone = env.TIMEZONE || 'America/Chicago';
	const joinWindow = meetJoinWindow(m, timeZone, serverNowMs);

	type PresenceResp = { count: number; peers: CallPeerSummary[]; deck?: DeckSyncState; recording?: RecordingSyncState; agenda?: string | null; polls?: MeetPoll[] };
	const emptyPresence: PresenceResp = { count: 0, peers: [] };
	const [slides, recordings, inviteToken, presence] = await Promise.all([
		listSlides(env.DB, m.id),
		isGuest ? Promise.resolve([]) : listRecordingSessions(env.DB, m.id),
		canManage ? meetGuestToken(env, m.id) : Promise.resolve(''),
		env.MEETING_ROOMS
			? env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${m.id}`))
					.fetch(`https://meeting-room/meeting-${m.id}/presence`)
					.then((r): Promise<PresenceResp> => (r.ok ? (r.json() as Promise<PresenceResp>) : Promise.resolve(emptyPresence)))
					.catch(() => emptyPresence)
			: Promise.resolve(emptyPresence)
	]);

	return {
		title: `${m.title} — Meet`,
		meeting: {
			id: m.id,
			title: m.title,
			date: m.date,
			time: m.time,
			end_time: m.end_time,
			kind: m.kind,
			location: m.location
		},
		viewer: viewer ? { id: viewer.id, name: viewer.name, role: viewer.role } : null,
		isGuest,
		guestToken: isGuest ? (guestToken ?? '') : '',
		canManage,
		canAddSlides: canManage || m.kind === 'event' || !!viewer,
		inviteToken,
		slides,
		recordings,
		initialPeers: presence.peers ?? [],
		initialDeck: presence.deck ?? { ...EMPTY_DECK_STATE },
		initialRecording: presence.recording ?? { ...EMPTY_RECORDING_STATE },
		initialAgenda: typeof presence.agenda === 'string' ? presence.agenda : (m.agenda || ''),
		initialPolls: Array.isArray(presence.polls) ? presence.polls : [],
		opensAtMs: joinWindow.opensAtMs,
		startAtMs: joinWindow.startAtMs,
		openMinsBefore: joinWindow.openMinsBefore,
		serverNowMs,
		timeZone
	};
};
