import { redirect } from '@sveltejs/kit';
import { requestsWrittenUpdates } from '$lib/meetings';
import { boardTasks } from '$lib/server/tasks';
import { addDays } from '$lib/dates';
import { all, first, groupStats, run, TASK_COUNT, MEETING_EXPECTED, MEETING_VISIBLE, TASK_SELECT, visible } from '$lib/server/db';
import { activeDecisionsForHome } from '$lib/server/decisions';
import { readForm, str } from '$lib/server/form';
import { listAnnouncements } from '$lib/server/integrations';
import { loadKbConfig } from '$lib/server/kb-structure';
import { clubNow, MEETING_HOME_SELECT, meetingTiming, notOver, openCheckIns } from '$lib/server/meetings';
import { canAssign, isExec } from '$lib/perm';
import { foldDaily } from '$lib/tasks';
import type { MeetingRow, TaskRow } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals: { env, viewer: v } }) => {
	const db = env.DB;
	const { date: today, time: nowTime } = clubNow(env.TIMEZONE);
	const toMin = (hhmm: string) => {
		const [h, m] = hhmm.split(':').map(Number);
		return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : -1;
	};
	const nowMin = toMin(nowTime);

	const [mine, assignedByMe, boardAssignedByMe, upcoming, clubOverdue, shared, checkIns, recentDone, recentMeetings, activeDecisions, announcements, kbConfig] = await Promise.all([
		all<TaskRow>(db, `${TASK_SELECT} WHERE t.assignee_id = ? AND t.status = 'open' ORDER BY t.due_date, t.id`, v.id),
		canAssign(v)
			? all<TaskRow>(db, `${TASK_SELECT} WHERE t.assigned_by = ? AND t.assignee_id != ? AND t.status = 'open' ORDER BY t.due_date, t.id LIMIT 300`, v.id, v.id)
			: Promise.resolve([]),
		canAssign(v)
			? boardTasks(db, v.id, { createdBy: v.id, excludeAssignee: v.id, assignedOnly: true, status: 'open' })
			: Promise.resolve([]),
		// What hasn't ended yet. A repeating meeting shows once, at its next date that isn't over.
		all<MeetingRow>(
			db,
			`${MEETING_HOME_SELECT} WHERE ${visible(v, MEETING_VISIBLE)} AND ${notOver('m', '?2', '?3')}
			 AND (m.series_id IS NULL OR m.date = (SELECT MIN(x.date) FROM meetings x WHERE x.series_id = m.series_id AND ${notOver('x', '?2', '?3')}))
			 ORDER BY m.date, m.time LIMIT 5`,
			v.id,
			today,
			nowTime
		),
		isExec(v) ? first<{ n: number; people: number }>(db, `SELECT ${TASK_COUNT} AS n, COUNT(DISTINCT t.assignee_id) AS people FROM tasks t WHERE t.status = 'open' AND t.due_date < ?`, today) : Promise.resolve(null),
		boardTasks(db, v.id, { assignee: v.id, status: 'open' }),
		openCheckIns(db, v, env.TIMEZONE),
		all<TaskRow>(db, `${TASK_SELECT} WHERE t.assignee_id = ? AND t.status = 'done' ORDER BY t.completed_at DESC, t.updated_at DESC LIMIT 5`, v.id),
		all<MeetingRow>(
			db,
			`${MEETING_HOME_SELECT} WHERE ${visible(v, MEETING_VISIBLE)} AND NOT (${notOver('m', '?2', '?3')})
			 ORDER BY m.date DESC, m.time DESC LIMIT 3`,
			v.id,
			today,
			nowTime
		),
		activeDecisionsForHome(db, v, 6),
		listAnnouncements(db, v, { limit: 3 }).catch(() => []),
		loadKbConfig(db).catch(() => null)
	]);

	// Meetings this week the viewer is expected at and hasn't written an update for + shared task progress in parallel.
	const updateMeetings = upcoming.filter((m) => requestsWrittenUpdates(m) && m.host_id !== v.id && m.cohost_id !== v.id);
	const [updateDue, groups] = await Promise.all([
		updateMeetings.length
			? all<{ id: number }>(
					db,
					`SELECT m.id FROM meetings m JOIN members mb ON mb.id = ?1 WHERE m.id IN (SELECT value FROM json_each(?4)) AND m.date BETWEEN ?2 AND ?3
					 AND ${MEETING_EXPECTED.replaceAll('?1', 'm.id')}
					 AND NOT EXISTS (SELECT 1 FROM meeting_updates u WHERE u.meeting_id = m.id AND u.member_id = ?1)`,
					v.id,
					today,
					addDays(today, 7),
					JSON.stringify(updateMeetings.map((m) => m.id))
				)
			: Promise.resolve([]),
		groupStats(db, assignedByMe)
	]);

	// Meetings happening right now (or starting within 15 minutes) get a prominent hero block on Home.
	const liveMeetings: (MeetingRow & { startingSoon: boolean })[] = [];
	const upcomingLater: MeetingRow[] = [];
	for (const m of upcoming) {
		const timing = meetingTiming(m, env.TIMEZONE);
		const mMin = m.time ? toMin(m.time) : -1;
		const startingSoon = !timing.started && m.date === today && mMin >= 0 && nowMin >= 0 && mMin - nowMin <= 15 && mMin - nowMin >= 0;
		if ((timing.started && !timing.ended) || startingSoon) {
			liveMeetings.push({ ...m, startingSoon });
		} else {
			upcomingLater.push(m);
		}
	}

	return {
		title: 'Home',
		updateDue: updateDue.map((r) => r.id),
		active: 'home' as const,
		today,
		weekOut: addDays(today, 7),
		mine: foldDaily(mine),
		assignedByMe,
		boardAssignedByMe,
		groups,
		liveMeetings,
		upcoming: upcomingLater,
		clubOverdue,
		shared,
		checkIns,
		recentDone,
		recentMeetings,
		activeDecisions,
		announcements,
		kbAreas: kbConfig?.sectionOrder ?? ['Project & teams', 'The club', 'Operations & governance']
	};
};

export const actions: Actions = {
	availability: async ({ request, locals: { env, viewer } }) => {
		const raw = (await readForm(request)).hours;
		if (typeof raw !== 'string' || raw.length > 32) redirect(303, '/?error=hours');
		const value = str(raw);
		const hours = value === '' ? null : Number(value);
		if (hours !== null && (!/^\d+(\.\d+)?$/.test(value) || hours < 0 || hours > 168)) redirect(303, '/?error=hours');
		await run(env.DB, 'UPDATE members SET available_hours = ? WHERE id = ?', hours, viewer.id);
		redirect(303, '/?ok=saved');
	}
};
