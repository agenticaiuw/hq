import { error, redirect } from '@sveltejs/kit';
import { addDays, daysBetween, formatDate, isDate, todayIn } from '$lib/dates';
import { meetingTeams, qualifiedMeetingTitle, requestsWrittenUpdates, STATUSES, teamNames, type Attachment } from '$lib/meetings';
import { canEditMeeting, canRunBusiness, canTakeAttendance, isExec } from '$lib/perm';
import { safeRedirect } from '$lib/server/auth';
import { activeMembers, all, first, MEETING_EXPECTED, meetingById, nowIso, roster, run, TASK_SELECT } from '$lib/server/db';
import { decisionsFromMeeting, meetingDecisionBlocks } from '$lib/server/decisions';
import { id, isHttpUrl, readForm, str, withNotice } from '$lib/server/form';
import { backlinksFor, canEdit as canEditKb, pagesFor as kbPagesFor } from '$lib/server/knowledge';
import {
	attendanceHistory, cadence, canWrite, editableMeeting, getMeetingLiveSnapshot, invitesAndSkips, LATER_IN_SERIES,
	laterInSeries, loadMeeting, mayCheckIn, meetingContent, meetingTiming, readMeeting, repeatDates, rosterFor,
	runnerFor, setTeams, setWho, summaryRevisions
} from '$lib/server/meetings';
import { announceCanceled, announceMeeting, MEETING_SOON_HOURS, meetingPeople, notifyHost, reminderTimes, remindKey } from '$lib/server/reminders';
import { listRecordingSessions, listSlides } from '$lib/server/meet-studio';
import { boardTasks } from '$lib/server/tasks';
import { rebuildWebsiteQuietly } from '$lib/server/website';
import type { AttendanceStatus, Env, Member, TaskRow, Viewer } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

const VIEWS = ['meeting', 'slides', 'attendance', 'library'] as const;
type MeetingView = (typeof VIEWS)[number];
type PastSeriesMeeting = { id: number; title: string; date: string; agenda: string; notes: string; summary?: string };

async function requireMeeting(env: Env, v: Viewer, rawId: string, needEdit = false) {
	const m = await loadMeeting(env, v, rawId);
	if (!m || (needEdit && !canEditMeeting(v, m))) error(404, 'Not found');
	return m;
}

async function loadPastSeries(db: D1Database, m: { id: number; series_id: number | null; date: string }): Promise<PastSeriesMeeting[]> {
	if (!m.series_id) return [];
	const sql = (cols: string) => `SELECT ${cols} FROM meetings WHERE series_id = ?1 AND (date < ?2 OR (date = ?2 AND id < ?3)) ORDER BY date DESC, id DESC LIMIT 30`;
	const rows = await all<PastSeriesMeeting>(db, sql('id, title, date, agenda, notes, summary'), m.series_id, m.date, m.id)
		.catch(() => all<PastSeriesMeeting>(db, sql('id, title, date, agenda, notes'), m.series_id, m.date, m.id));
	return rows.map((r) => ({ id: r.id, title: r.title, date: r.date, agenda: r.agenda.trim(), notes: (r.summary || r.notes || '').trim() }));
}

export const load: PageServerLoad = async ({ params, url, locals: { env, viewer: v } }) => {
	const m = await requireMeeting(env, v, params.id);
	if (url.searchParams.get('join') === '1') redirect(302, `/meet/${m.id}`);
	const db = env.DB, zone = env.TIMEZONE, today = todayIn(zone), exec = isExec(v), editable = canEditMeeting(v, m);
	const canManageLive = editable || v.id === m.host_id || v.id === m.cohost_id;
	const mTeamIds = meetingTeams(m).map((t) => t.id);
	const [rosterRows, actions, people, toRemind, content, attendance, summary, series, updates, pastSeries, readableKb, callPresence, liveState, ratifiedDecisions, decisionTeams, rawBoardTasks, backlinks, slides, recordings] = await Promise.all([
		rosterFor(db, m),
		all<TaskRow>(db, `${TASK_SELECT} WHERE t.meeting_id = ? ORDER BY t.status = 'open' DESC, t.due_date, a.name`, m.id),
		editable ? activeMembers(db) : Promise.resolve([] as Member[]),
		editable && m.date >= today ? meetingPeople(db, m) : Promise.resolve([] as Member[]),
		meetingContent(db, m.id),
		attendanceHistory(db, m, v),
		summaryRevisions(db, m.id),
		editable ? laterInSeries(db, m) : Promise.resolve([]),
		all<{ member_id: number; name: string; body: string; updated_at: string }>(db, 'SELECT u.member_id, mb.name, u.body, u.updated_at FROM meeting_updates u JOIN members mb ON mb.id = u.member_id WHERE u.meeting_id = ? ORDER BY u.updated_at', m.id),
		loadPastSeries(db, m),
		kbPagesFor(db, v).catch(() => []),
		env.MEETING_ROOMS
			? env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${m.id}`)).fetch(`https://meeting-room/meeting-${m.id}/presence`)
				.then((r) => (r.ok ? (r.json() as Promise<{ count: number; peers: Array<{ peerId: string; memberId: number; name: string; mic: boolean; cam: boolean; screen: boolean; hand: boolean }> }>) : { count: 0, peers: [] }))
				.catch(() => ({ count: 0, peers: [] }))
			: Promise.resolve({ count: 0, peers: [] }),
		getMeetingLiveSnapshot(db, m.id, v.id, canManageLive),
		decisionsFromMeeting(db, v, m.id),
		all<{ id: number; name: string; kind: string }>(db, `SELECT id, name, kind FROM teams WHERE archived = 0 ${exec ? '' : "AND kind = 'project'"} ORDER BY kind = 'exec' DESC, name COLLATE NOCASE`),
		mTeamIds.length ? boardTasks(db, v.id, { teamIds: mTeamIds, status: 'open', excludeExec: !exec }).catch(() => []) : Promise.resolve([]),
		backlinksFor(db, v, `/meetings/${m.id}`, m.id),
		listSlides(db, m.id),
		listRecordingSessions(db, m.id)
	]);
	const [decisionsById, kbPages] = await Promise.all([
		meetingDecisionBlocks(db, v, m.id, `${m.agenda}\n${m.summary ?? ''}`, ratifiedDecisions),
		Promise.all(readableKb.map(async (p) => ({ slug: p.slug, title: p.title, area: p.area, editable: await canEditKb(db, v, p) })))
	]);
	const remindAt = reminderTimes(m, MEETING_SOON_HOURS, zone), remindKeyNow = remindKey(m);
	const remindAhead = [m.reminded_day_for !== remindKeyNow && remindAt.day, m.reminded_soon_for !== remindKeyNow && remindAt.soon].filter((t): t is number => typeof t === 'number' && t > Date.now());
	const roster_ = rosterRows.map(({ id, name, email, status, self_report }) => ({ id, name, email: exec || id === v.id ? email : '', status, self_report }));
	const timing = meetingTiming(m, zone), view = url.searchParams.get('view') as MeetingView | null;
	const requestsUpdates = requestsWrittenUpdates(m), myAttendance = roster_.find((r) => r.id === v.id);
	const unassignedTasks = rawBoardTasks
		.filter((b) => !b.is_assigned && (b.status === 'open' || b.status === 'in_progress')).sort((a, b) => a.due_date.localeCompare(b.due_date));

	return {
		title: qualifiedMeetingTitle(m.title, m.all_leads ? 'All Leads' : m.kind === 'event' ? 'Club event' : teamNames(m), !!m.all_leads), active: 'meetings' as const, m, today, zone, appUrl: env.APP_URL, editable,
		canTakeAttendance: canTakeAttendance(v, m), roster: roster_, actions, unassignedTasks, people: roster(people),
		others: m.all_leads ? [] : roster(people.filter((p) => !roster_.some((r) => r.id === p.id))),
		toRemind: toRemind.length, reminded: m.reminded_day_for === remindKeyNow || m.reminded_soon_for === remindKeyNow,
		remindAhead, content, pastSeries, kbPages, callPeers: callPresence.peers, liveState: { ...liveState, decisionsById },
		ratifiedDecisions, decisionTeams, slides, slidesCount: slides.length, canManageSlides: canManageLive, canAddSlides: true, recordings,
		attendance: {
			history: attendance.history.map(({ id, title, date }) => ({ id, title, date })),
			rows: attendance.rows, expected: attendance.expected, kind: m.kind,
			started: attendance.history.filter((h) => meetingTiming(h, zone).started).map((h) => h.id)
		},
		summary, updates, requestsUpdates, backlinks,
		mayUpdate: requestsUpdates && !timing.ended && !!myAttendance && v.id !== m.host_id && v.id !== m.cohost_id,
		seriesLeft: series.length, started: timing.started, ended: timing.ended,
		selectedView: (view && VIEWS.includes(view) ? view : 'meeting') as MeetingView,
		defaultDue: addDays(m.date > today ? m.date : today, 7),
		canCheckIn: mayCheckIn(m, zone, myAttendance), myStatus: myAttendance?.status ?? null
	};
};

export const actions: Actions = {
	save: async ({ params, request, locals: { env, viewer: v } }) => {
		const existing = await requireMeeting(env, v, params.id, true);
		const form = await readForm(request), m = readMeeting(form);
		if (form.agenda === undefined) m.agenda = existing.agenda;
		if (form.notes === undefined) m.notes = existing.notes;
		if (form.doc_url === undefined) m.docUrl = existing.doc_url;
		if (m.allLeads || m.kind === 'event') m.teamIds = [await runnerFor(env.DB, v, existing)].filter((t) => t !== null);
		const teamId = m.teamIds.includes(existing.team_id) ? existing.team_id : m.teamIds[0];
		const edit = `/meetings/${existing.id}/edit?error=`;
		if (!m.title) redirect(303, edit + 'missing');
		if (!teamId) redirect(303, edit + 'team');
		if (!isDate(m.date)) redirect(303, edit + 'date');
		if (m.badTime) redirect(303, edit + 'time');
		const retimed = m.date !== existing.date || m.time !== existing.time || m.endTime !== existing.end_time, reason = str(form.reason, 300);
		if (retimed && existing.date >= todayIn(env.TIMEZONE) && !reason) redirect(303, edit + 'reason-change');
		const before = new Set(meetingTeams(existing).map((t) => t.id));
		if (!isExec(v) && m.teamIds.some((t) => !before.has(t) && !v.leadOf.has(t))) redirect(303, edit + 'forbidden');
		const db = env.DB, now = nowIso(), who = await invitesAndSkips(db, m, m.teamIds);
		const wasOn = new Set((await meetingPeople(db, existing)).map((p) => p.id)), canPub = canRunBusiness(v);
		const pub = canPub ? Number(m.publishWebsite) : Number(existing.publish_website ?? 0);
		const pubSummary = canPub ? (m.publishWebsite ? m.publicSummary : existing.public_summary ?? '') : existing.public_summary ?? '';
		const stmts = [
			db.prepare('UPDATE meetings SET kind = ?, team_id = ?, title = ?, date = ?, time = ?, end_time = ?, location = ?, doc_url = ?, agenda = ?, notes = ?, host_id = ?, cohost_id = ?, all_leads = ?, publish_website = ?, public_summary = ?, updated_at = ? WHERE id = ?')
				.bind(m.kind, teamId, m.title, m.date, m.time, m.endTime, m.location, m.docUrl, m.agenda, m.notes, m.host, m.cohost, Number(m.allLeads), pub, pubSummary, now, existing.id),
			...setTeams(db, m.teamIds, '?1', existing.id),
			...setWho(db, who, '?1', existing.id)
		];
		const later = await laterInSeries(db, existing), every = Number(str(form.repeat));
		const scope = later.length ? str(form.series) === '1' : every > 0;
		let dates: string[] = [];
		if (scope) {
			let until = str(form.until);
			if (until && until === str(form.until_was)) until = addDays(until, daysBetween(existing.date, m.date));
			if (!isDate(until) || until < m.date) redirect(303, edit + 'until');
			dates = repeatDates(m.date, every || cadence(existing.date, later), until).slice(1);
			const seriesId = existing.series_id ?? existing.id;
			if (!existing.series_id) stmts.push(db.prepare('UPDATE meetings SET series_id = ?1 WHERE id = ?1').bind(existing.id));
			const update = db.prepare('UPDATE meetings SET kind = ?, team_id = ?, title = ?, date = ?, time = ?, end_time = ?, location = ?, doc_url = ?, host_id = ?, cohost_id = ?, all_leads = ?, publish_website = ?, public_summary = ?, updated_at = ? WHERE id = ?');
			later.forEach((o, i) => stmts.push(i < dates.length ? update.bind(m.kind, teamId, m.title, dates[i], m.time, m.endTime, m.location, m.docUrl, m.host, m.cohost, Number(m.allLeads), pub, pubSummary, now, o.id) : db.prepare('DELETE FROM meetings WHERE id = ?').bind(o.id)));
			const insert = db.prepare('INSERT INTO meetings (team_id, kind, series_id, title, date, time, end_time, location, doc_url, agenda, notes, created_by, host_id, cohost_id, all_leads, publish_website, public_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
			for (const d of dates.slice(later.length)) stmts.push(insert.bind(teamId, m.kind, seriesId, m.title, d, m.time, m.endTime, m.location, m.docUrl, m.agenda, '', v.id, m.host, m.cohost, Number(m.allLeads), pub, pubSummary));
			await db.batch(stmts);
			stmts.length = 0;
			const rest = [`SELECT id ${LATER_IN_SERIES}`, seriesId, m.date, teamId] as const;
			stmts.push(...setTeams(db, m.teamIds, ...rest), ...setWho(db, who, ...rest));
		}
		if (stmts.length) await db.batch(stmts);
		if (pub || existing.publish_website) await rebuildWebsiteQuietly(env);
		const meeting = await meetingById(db, existing.id);
		if (meeting) await notifyHost(env, meeting, v.id, [existing.host_id, existing.cohost_id]);
		if (str(form.notify) !== '1' || !meeting) redirect(303, `/meetings/${existing.id}?ok=saved`);
		const changes = { date: m.date !== existing.date, time: m.time !== existing.time || m.endTime !== existing.end_time, place: m.location !== existing.location, repeating: scope && dates.length > 0 && !later.length, laterDates: scope && later.length > 0 && (dates.length !== later.length || dates.some((d, i) => d !== later[i].date)) };
		const added = (await meetingPeople(db, meeting)).map((p) => p.id).filter((p) => !wasOn.has(p));
		const repeats = scope && dates.length ? `It repeats every ${(every || cadence(existing.date, later)) === 14 ? '2 weeks' : 'week'} until ${formatDate(dates[dates.length - 1], todayIn(env.TIMEZONE))}.` : undefined;
		const result = changes.date || changes.time || changes.place || changes.repeating || changes.laterDates
			? await announceMeeting(env, meeting, { mode: 'changed', changes, repeats, why: reason ? { reason, by: v.name } : undefined })
			: added.length ? await announceMeeting(env, meeting, { mode: 'added', repeats, only: added }) : { sent: 0, error: '' };
		redirect(303, result.error ? `/meetings/${existing.id}?error=unsent` : `/meetings/${existing.id}?ok=${result.sent ? 'saved-emailed' : 'saved'}`);
	},
	announce: async ({ params, locals: { env, viewer: v } }) => {
		const m = await requireMeeting(env, v, params.id, true);
		const later = await laterInSeries(env.DB, m);
		const repeats = later.length ? `It repeats every ${cadence(m.date, later) === 14 ? '2 weeks' : 'week'} until ${formatDate(later[later.length - 1].date, todayIn(env.TIMEZONE))}.` : undefined;
		const result = await announceMeeting(env, m, { repeats });
		redirect(303, `/meetings/${m.id}?${result.error ? 'error=unsent' : 'ok=announced'}`);
	},
	attendance: async ({ params, request, locals: { env, viewer: v } }) => {
		const m = await requireMeeting(env, v, params.id);
		if (!canTakeAttendance(v, m)) error(403, 'Only the meeting host can take attendance.');
		const form = await readForm(request), valid = new Set(STATUSES.map(([s]) => s)), stmts: D1PreparedStatement[] = [];
		const upsert = (memberId: number, status: string) =>
			env.DB.prepare('INSERT INTO attendance (meeting_id, member_id, status) SELECT ?1, ?2, ?3 WHERE ?4 = 0 OR ?2 IN (SELECT member_id FROM all_lead_attendees) ON CONFLICT(meeting_id, member_id) DO UPDATE SET status = excluded.status, self_report = 0').bind(m.id, memberId, status, m.all_leads);
		for (const [key, value] of Object.entries(form)) {
			const memberId = key.startsWith('att_') ? id(key.slice(4)) : null, status = str(value);
			if (memberId && valid.has(status as AttendanceStatus)) stmts.push(upsert(memberId, status));
		}
		const added = id(form.add);
		if (added) stmts.push(upsert(added, 'present'));
		if (stmts.length) await env.DB.batch(stmts);
		redirect(303, `/meetings/${m.id}?view=attendance&ok=attendance`);
	},
	checkIn: async ({ params, request, locals: { env, viewer: v } }) => {
		const m = await requireMeeting(env, v, params.id);
		const form = await readForm(request), status = str(form.status), timing = meetingTiming(m, env.TIMEZONE);
		const path = `/meetings/${m.id}`, back = str(form.back) ? safeRedirect(str(form.back)) : null;
		if (!timing.started || timing.ended || (status !== 'present' && status !== 'late')) redirect(303, withNotice(back ?? path, 'error', 'forbidden'));
		const result = await run(env.DB, `INSERT INTO attendance (meeting_id, member_id, status, self_report) SELECT ?1, mb.id, ?4, 1 FROM members mb WHERE mb.id = ?3 AND mb.active = 1 AND (?2 = 'event' OR ${MEETING_EXPECTED}) ON CONFLICT(meeting_id, member_id) DO UPDATE SET status = excluded.status WHERE attendance.self_report = 1`, m.id, m.kind, v.id, status);
		const to = back ?? `${path}?view=attendance`;
		redirect(303, result.meta.changes ? withNotice(to, 'ok', 'attendance') : withNotice(to, 'error', 'forbidden'));
	},
	delete: async ({ params, url, request, locals: { env, viewer: v } }) => {
		const m = await requireMeeting(env, v, params.id);
		if (!(isExec(v) || m.created_by === v.id)) error(404, 'Not found');
		const db = env.DB, today = todayIn(env.TIMEZONE), form = await readForm(request);
		const explicitFollowing = url.searchParams.get('following') ?? str(form.following);
		const following = (explicitFollowing === '1' || (explicitFollowing !== '0' && str(form.series) === '1')) && !!m.series_id;
		const later = following ? await laterInSeries(db, m) : [];
		const upcoming = [{ id: m.id, date: m.date }, ...later].filter((x) => x.date >= today), reason = str(form.reason, 300);
		if (upcoming.length && !reason) redirect(303, `/meetings/${m.id}/edit?error=reason`);
		const people = new Map<number, Member>();
		for (const x of upcoming) for (const p of await meetingPeople(db, x)) people.set(p.id, p);
		const stmts = [db.prepare('DELETE FROM meetings WHERE id = ?').bind(m.id)];
		if (following) stmts.push(db.prepare(`DELETE ${LATER_IN_SERIES}`).bind(m.series_id, m.date, m.team_id));
		await db.batch(stmts);
		if (!upcoming.length) redirect(303, '/meetings?ok=deleted');
		const result = await announceCanceled(env, { ...m, date: upcoming[0].date }, [...people.values()], upcoming.slice(1).map((x) => x.date), { reason, by: v.name });
		redirect(303, `/meetings?${result.error ? 'error=unsent' : result.sent ? 'ok=canceled' : 'ok=deleted'}`);
	},
	removeFile: async ({ params, request, locals: { env, viewer: v } }) => {
		const m = await requireMeeting(env, v, params.id);
		const fileId = str((await readForm(request)).file, 100);
		const file = fileId ? await first<Attachment>(env.DB, 'SELECT * FROM meeting_attachments WHERE meeting_id = ? AND id = ? AND removed = 0', m.id, fileId) : null;
		if (!file || !canWrite(v, file.author_id)) error(404, 'Not found');
		await run(env.DB, 'UPDATE meeting_attachments SET removed = 1 WHERE id = ?', file.id);
		redirect(303, `/meetings/${m.id}?ok=saved#files`);
	},
	addLink: async ({ params, request, locals: { env, viewer } }) => {
		const m = await requireMeeting(env, viewer, params.id);
		const form = await readForm(request), name = str(form.name, 200), linkUrl = str(form.url, 2048);
		if (!name) redirect(303, `/meetings/${m.id}?error=missing#files`);
		if (!isHttpUrl(linkUrl)) redirect(303, `/meetings/${m.id}?error=library-link#files`);
		await run(env.DB, "INSERT INTO meeting_library_links (id, meeting_id, original_meeting_id, author_id, name, url, created_at) VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))", crypto.randomUUID(), m.id, m.id, viewer.id, name, linkUrl);
		redirect(303, `/meetings/${m.id}?ok=saved#files`);
	},
	removeLink: async ({ params, request, locals: { env, viewer } }) => {
		const m = await requireMeeting(env, viewer, params.id);
		const linkId = str((await readForm(request)).link, 100);
		const link = linkId ? await first<{ author_id: number | null }>(env.DB, 'SELECT author_id FROM meeting_library_links WHERE id = ? AND meeting_id = ? AND removed = 0', linkId, m.id) : null;
		if (!link || !canWrite(viewer, link.author_id)) error(404, 'Not found');
		await run(env.DB, 'UPDATE meeting_library_links SET removed = 1 WHERE id = ? AND meeting_id = ?', linkId, m.id);
		redirect(303, `/meetings/${m.id}?ok=deleted#files`);
	},
	deleteForm: async ({ params, locals: { env, viewer } }) => {
		const m = await editableMeeting(env, viewer, params.id);
		if (!m) error(404, 'Not found');
		await run(env.DB, 'DELETE FROM forms WHERE meeting_id = ?', m.id);
		redirect(303, `/meetings/${m.id}?ok=deleted`);
	}
};
