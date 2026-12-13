import { error, text } from '@sveltejs/kit';
import { addDays, formatDate, formatTimeRange, isDate, todayIn } from '$lib/dates';
import { canSeeMeeting } from '$lib/perm';
import { findMemberByDiscord, timingSafeEqualStr } from '$lib/server/auth';
import { MEETING_SELECT, all, loadViewer, teamNames } from '$lib/server/db';
import { knowledgeText } from '$lib/server/knowledge';
import { liveValues } from '$lib/server/website';
import type { Member, MeetingRow, Viewer } from '$lib/types';
import type { RequestHandler } from './$types';

const handle = (s: string) => s.trim().toLowerCase().replace(/^@/, '').replace(/\s*\(.*\)$/, '').replace(/#\d{1,4}$/, '');

export const GET: RequestHandler = async ({ params, url, request, locals: { env } }) => {
	const auth = request.headers.get('Authorization') ?? '';
	if (!env.BADGER_TOKEN || !timingSafeEqualStr(auth, `Bearer ${env.BADGER_TOKEN}`)) error(401, 'Not signed');
	if (params.kind === 'knowledge') {
		const body = await knowledgeText(env.DB, url.searchParams.get('exec') === '1', liveValues);
		return text(body || 'The Handbook is empty.', { headers: { 'Cache-Control': 'no-store' } });
	}
	if (params.kind === 'meetings') {
		const today = todayIn(env.TIMEZONE);
		const from = isDate(url.searchParams.get('from')) ? url.searchParams.get('from')! : today;
		const to = isDate(url.searchParams.get('to')) ? url.searchParams.get('to')! : addDays(from, 13);
		if (to < from || to > addDays(from, 92)) error(400, 'Pick at most three months, with to on or after from.');
		const discordId = (url.searchParams.get('discord_id') ?? '').trim();
		const username = (url.searchParams.get('discord') ?? '').split(',').map((s) => s.trim()).find(Boolean) ?? '';
		const member = await findMemberByDiscord(env.DB, { id: discordId, username });
		const viewer: Viewer | null = member ? await loadViewer(env.DB, member) : null;
		const exec = viewer?.role === 'exec' || (!viewer && url.searchParams.get('exec') === '1');
		const meetings = await all<MeetingRow>(env.DB, `${MEETING_SELECT} WHERE m.date BETWEEN ? AND ? ORDER BY m.date, m.time, m.id`, from, to);
		const listed = new Set<number>(
			viewer
				? (await all<{ meeting_id: number }>(env.DB, 'SELECT meeting_id FROM attendance WHERE member_id = ?1 UNION SELECT meeting_id FROM meeting_invites WHERE member_id = ?1', viewer.id)).map((r) => r.meeting_id)
				: []
		);
		const shown = meetings.filter((m) => exec || (viewer ? canSeeMeeting(viewer, m, listed.has(m.id)) : m.kind === 'event'));
		const teams = viewer ? (await all<{ name: string }>(env.DB, 'SELECT t.name FROM team_members x JOIN teams t ON t.id = x.team_id WHERE x.member_id = ? AND t.archived = 0 ORDER BY t.name', viewer.id)).map((t) => t.name) : [];
		const who = viewer
			? `${viewer.name} (on the hub roster${viewer.role === 'exec' ? ' as an exec' : ''}; teams: ${teams.join(', ') || 'none'})`
			: exec
				? 'an exec (by Discord role; their Discord name is not on any hub profile)'
				: 'someone whose Discord name is not on any hub profile, so only club events are shown. Their team\'s meetings appear once they add their Discord username to their hub profile';
		const lines = shown.map((m) => `- ${formatDate(m.date, today)} (${m.date}), ${formatTimeRange(m.time, m.end_time) || 'time not set'}: ${m.title} [${m.kind === 'event' ? 'club event' : `${teamNames(m)} team`}]${m.location ? ` at ${m.location}` : ''}${m.host_name ? `; hosted by ${m.host_name}` : ''}`);
		return text(`Meetings and events in the hub from ${from} to ${to}, as seen by ${who}. Today in club time (${env.TIMEZONE}) is ${formatDate(today)} (${today}).\n\n${lines.length ? lines.join('\n') : 'None in these dates.'}`, {
			headers: { 'Content-Type': 'text/plain; charset=utf-8' }
		});
	}
	error(404, 'Not found');
};
