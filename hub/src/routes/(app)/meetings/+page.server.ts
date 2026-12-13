import { redirect } from '@sveltejs/kit';
import { addDays, formatDate, isDate, todayIn } from '$lib/dates';
import type { MeetingListRow } from '$lib/meetings';
import { canRunBusiness, isExec } from '$lib/perm';
import { all, meetingById, MEETING_VISIBLE, teams, visible } from '$lib/server/db';
import { readForm, str } from '$lib/server/form';
import { saveStandalonePublicField, standalonePublicField } from '$lib/server/knowledge-public';
import { valuesFromSections } from '$lib/server/knowledge';
import { clubNow, invitesAndSkips, LIST_SELECT, notOver, readMeeting, repeatDates, runnerFor, setTeams, setWho, UPCOMING_LIST_SELECT } from '$lib/server/meetings';
import { announceMeeting, notifyHost } from '$lib/server/reminders';
import { rebuildWebsiteQuietly, siteFeed } from '$lib/server/website';
import { first } from '$lib/server/db';
import type { Actions, PageServerLoad } from './$types';

/** Upcoming shows this many days; anything later (mostly repeats) folds away. */
const SOON_DAYS = 21;

export const load: PageServerLoad = async ({ url, locals: { env, viewer: v } }) => {
	const { date: today, time: nowTime } = clubNow(env.TIMEZONE);
	const q = url.searchParams;
	const view = q.get('view') === 'past' ? 'past' : 'upcoming';
	const events = q.get('kind') === 'event';
	const selectedTeams = [...new Set(q.getAll('team').flatMap((value) => value.split(',')).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
	const where = [visible(v, MEETING_VISIBLE)];
	const params: (string | number)[] = [v.id, today, nowTime];
	// A meeting moves from upcoming to past when it ends, not at midnight.
	const upcomingNow = notOver('m', '?2', '?3');
	if (events) where.push("m.kind = 'event'");
	if (selectedTeams.length) where.push(`m.id IN (SELECT meeting_id FROM meeting_teams WHERE team_id IN (SELECT value FROM json_each(?${params.push(JSON.stringify(selectedTeams))})))`);
	const business = canRunBusiness(v);
	const feedPromise = business ? siteFeed(env.DB) : Promise.resolve(null);
	const [upcoming, past, upcomingCountRow, pastCountRow, teamList, feed] = await Promise.all([
		view === 'upcoming'
			? all<MeetingListRow>(env.DB, `${UPCOMING_LIST_SELECT} WHERE ${where.join(' AND ')} AND ${upcomingNow} ORDER BY m.date, m.time LIMIT 300`, ...params)
			: Promise.resolve([] as MeetingListRow[]),
		view === 'past'
			? all<MeetingListRow>(env.DB, `${LIST_SELECT} WHERE ${where.join(' AND ')} AND NOT ${upcomingNow} ORDER BY m.date DESC, m.time DESC LIMIT 150`, ...params)
			: Promise.resolve([] as MeetingListRow[]),
		view === 'past'
			? first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM meetings m JOIN teams tm ON tm.id = m.team_id WHERE ${where.join(' AND ')} AND ${upcomingNow}`, ...params)
			: Promise.resolve(null),
		view === 'upcoming'
			? first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM meetings m JOIN teams tm ON tm.id = m.team_id WHERE ${where.join(' AND ')} AND NOT ${upcomingNow}`, ...params)
			: Promise.resolve(null),
		teams(env.DB),
		feedPromise
	]);
	const eventsField = feed ? await standalonePublicField(env.DB, 'events', true, feed) : null;
	const live = feed ? valuesFromSections(feed.sections) : {};
	const cutoff = addDays(today, SOON_DAYS);
	return {
		title: 'Meetings / Events',
		active: 'meetings' as const,
		today,
		cutoff,
		view,
		events,
		selectedTeams,
		upcomingCount: view === 'upcoming' ? upcoming.length : (upcomingCountRow?.n ?? 0),
		pastCount: view === 'past' ? past.length : (pastCountRow?.n ?? 0),
		soon: upcoming.filter((m) => m.date <= cutoff),
		later: upcoming.filter((m) => m.date > cutoff),
		past,
		teams: (isExec(v) ? teamList : teamList.filter((t) => v.teamIds.has(t.id) && t.kind === 'project')).map(({ id, name }) => ({ id, name })),
		eventsField,
		live
	};
};

export const actions: Actions = {
	// A new meeting, or a series of them when it repeats (or saving the website Events block).
	default: async ({ request, locals: { env, viewer: v } }) => {
		const form = await readForm(request);
		if (str(form.section) === 'events') {
			return saveStandalonePublicField(
				new Request(request.url, { method: 'POST', body: new URLSearchParams(Object.entries(form).map(([k, val]) => [k, String(val ?? '')])) }),
				env,
				v,
				'events',
				'/meetings'
			);
		}
		const m = readMeeting(form);
		if (m.allLeads || m.kind === 'event') m.teamIds = [await runnerFor(env.DB, v)].filter((t) => t !== null);
		const teamId = m.teamIds[0];
		const back = `/meetings/new${m.kind === 'event' ? '?kind=event&' : '?'}error=`;
		if (!m.title) redirect(303, back + 'missing');
		if (!teamId) redirect(303, back + 'team');
		if (!isDate(m.date)) redirect(303, back + 'date');
		if (m.badTime) redirect(303, back + 'time');
		if (!isExec(v) && m.teamIds.some((t) => !v.leadOf.has(t))) redirect(303, back + 'forbidden');
		const every = Number(str(form.repeat));
		const until = str(form.until);
		if (every && (!isDate(until) || until < m.date)) redirect(303, back + 'until');
		const dates = repeatDates(m.date, every, until);

		const db = env.DB;
		const who = await invitesAndSkips(db, m, m.teamIds);
		const pub = canRunBusiness(v) && m.publishWebsite ? 1 : 0;
		const pubSummary = canRunBusiness(v) ? m.publicSummary : '';
		const insert = (date: string, notes: string, seriesId: number | null) =>
			db
				.prepare('INSERT INTO meetings (team_id, kind, series_id, title, date, time, end_time, location, doc_url, agenda, notes, created_by, host_id, cohost_id, all_leads, publish_website, public_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
				.bind(teamId, m.kind, seriesId, m.title, date, m.time, m.endTime, m.location, m.docUrl, m.agenda, notes, v.id, m.host, m.cohost, Number(m.allLeads), pub, pubSummary);
		const firstId = Number((await insert(m.date, m.notes, null).run()).meta.last_row_id);
		const created = 'SELECT id FROM meetings WHERE id = ?1 OR series_id = ?1';
		await db.batch([
			// Repeats copy everything but the notes, and share the first one's id.
			...(dates.length > 1 ? [db.prepare('UPDATE meetings SET series_id = ?1 WHERE id = ?1').bind(firstId), ...dates.slice(1).map((d) => insert(d, '', firstId))] : []),
			...setTeams(db, m.teamIds, created, firstId),
			...setWho(db, who, created, firstId)
		]);
		if (pub) await rebuildWebsiteQuietly(env);
		const ok = dates.length > 1 ? 'scheduled' : 'created';
		const made = await meetingById(db, firstId);
		if (made) await notifyHost(env, made, v.id);
		if (str(form.notify) !== '1') redirect(303, `/meetings/${firstId}?ok=${ok}`);

		const meeting = await meetingById(db, firstId);
		const today = todayIn(env.TIMEZONE);
		const repeats = dates.length > 1 ? `It repeats every ${every === 7 ? 'week' : '2 weeks'} until ${formatDate(dates[dates.length - 1], today)}.` : undefined;
		const result = meeting ? await announceMeeting(env, meeting, { repeats }) : { sent: 0, error: 'not found' };
		if (result.error) redirect(303, `/meetings/${firstId}?error=unsent`);
		redirect(303, `/meetings/${firstId}?ok=${!result.sent ? ok : ok === 'scheduled' ? 'scheduled-emailed' : 'emailed'}`);
	}
};
