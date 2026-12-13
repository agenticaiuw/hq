import { error, redirect } from '@sveltejs/kit';
import { foldDaily } from '$lib/tasks';
import { qualifiedMeetingTitle } from '$lib/meetings';
import { boardTasks } from '$lib/server/tasks';
import { todayIn } from '$lib/dates';
import { all, MEETING_VISIBLE, memberByEmail, memberById, run, TASK_SELECT, TASK_VISIBLE, visible } from '$lib/server/db';
import { id, isEmail, list, readForm, str } from '$lib/server/form';
import { splitTitles } from '$lib/ui';
import { topicForSection } from '$lib/server/knowledge-public';
import { BOARD_SQL, boardPerson, deletePerson, type BoardRow } from '$lib/server/teams';
import { canManageRoles, isExec, isOwner } from '$lib/server/form';
import { memberGithubItems, syncDiscordRolesQuietly } from '$lib/server/integrations';
import { sectionData } from '$lib/server/site';
import { rebuildWebsiteQuietly } from '$lib/server/website';
import type { AttendanceStatus, MeetingRow, Role, TaskRow, Team } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ params, locals: { env, viewer: v } }) => {
	const db = env.DB;
	const today = todayIn(env.TIMEZONE);
	const personId = id(params.id);
	const row = personId ? (await all<BoardRow>(db, `${BOARD_SQL} WHERE m.id = ?2`, today, personId))[0] : null;
	if (!row) error(404, 'Not found');
	const self = row.id === v.id;
	const exec = isExec(v);
	const rolesOk = exec && (await canManageRoles(db, v));
	const [tasks, meetings, memberships, allShared, boardSection, boardTopic, writtenUpdates, mentionedMeetings, githubItems] = await Promise.all([
		all<TaskRow>(
			db,
			`${TASK_SELECT} WHERE t.assignee_id = ?2 AND ${visible(v, TASK_VISIBLE)} ORDER BY t.status = 'open' DESC, CASE WHEN t.status = 'open' THEN t.due_date END, t.completed_at DESC LIMIT 60`,
			v.id,
			row.id
		),
		all<MeetingRow & { status: AttendanceStatus }>(
			db,
			`SELECT m.*, tm.name AS team_name, tm.kind AS team_kind, a.status FROM attendance a
			 JOIN meetings m ON m.id = a.meeting_id JOIN teams tm ON tm.id = m.team_id
			 WHERE a.member_id = ?2 AND ${visible(v, MEETING_VISIBLE)} ORDER BY m.date DESC LIMIT 30`,
			v.id,
			row.id
		),
		all<Team & { is_lead: number; team_title: string; can_manage_page: number }>(
			db,
			'SELECT t.*, x.is_lead, x.title AS team_title, x.can_manage_page FROM team_members x JOIN teams t ON t.id = x.team_id WHERE x.member_id = ? AND t.archived = 0 ORDER BY t.name',
			row.id
		),
		boardTasks(db, v.id, { assignee: row.id }),
		sectionData(db, 'board').catch(() => null),
		topicForSection(db, 'board').catch(() => null),
		all<{ meeting_id: number; meeting_title: string; meeting_date: string; all_leads: number; kind: string; team_name: string | null; body: string }>(
			db,
			`SELECT m.id AS meeting_id, m.title AS meeting_title, m.date AS meeting_date, m.all_leads, m.kind, tm.name AS team_name, u.body
			 FROM meeting_updates u
			 JOIN meetings m ON m.id = u.meeting_id
			 LEFT JOIN teams tm ON tm.id = m.team_id
			 WHERE u.member_id = ?2 AND ${visible(v, MEETING_VISIBLE)}
			 ORDER BY m.date DESC, u.updated_at DESC LIMIT 20`,
			v.id,
			row.id
		).catch(() => []),
		all<{ id: number; title: string; date: string; all_leads: number; kind: string; team_name: string | null; agenda: string; notes: string }>(
			db,
			`SELECT m.id, m.title, m.date, m.all_leads, m.kind, tm.name AS team_name, m.agenda, m.notes
			 FROM meetings m
			 LEFT JOIN teams tm ON tm.id = m.team_id
			 WHERE (m.agenda LIKE ?2 OR m.notes LIKE ?2) AND ${visible(v, MEETING_VISIBLE)}
			 ORDER BY m.date DESC, m.id DESC LIMIT 25`,
			v.id,
			`%(/people/${row.id})%`
		).catch(() => []),
		memberGithubItems(db, row.id, row.github ?? '', 12)
	]);
	const labelMeeting = (mt: { title: string; all_leads?: number; kind?: string; team_name?: string | null }) =>
		qualifiedMeetingTitle(mt.title, mt.all_leads ? 'All Leads' : mt.kind === 'event' ? 'Club event' : (mt.team_name ?? ''), !!mt.all_leads);
	const mentionToken = `(/people/${row.id})`;
	const meetingMentions: { meeting_id: number; meeting_title: string; meeting_date: string; line: string }[] = [];
	for (const mt of mentionedMeetings) {
		const mtTitle = labelMeeting(mt);
		for (const raw of `${mt.agenda}\n${mt.notes}`.split(/\r?\n/)) {
			const line = raw.trim();
			if (line && line.includes(mentionToken)) {
				meetingMentions.push({ meeting_id: mt.id, meeting_title: mtTitle, meeting_date: mt.date, line });
			}
		}
	}
	const boardCards = Array.isArray(boardSection?.data?.members) ? (boardSection.data.members as Record<string, unknown>[]) : [];
	const onBoard = boardCards.some((m) => Number(m.member) === row.id || (!m.member && String(m.name ?? '') === row.name));
	// Email and stats are for execs and the person themself.
	const bp = boardPerson(row);
	const person = {
		...bp,
		email: exec || self ? row.email : '',
		...(exec || self ? {} : { open: 0, overdue: 0, done: 0, on_time: 0, marked: 0, attended: 0, excused: 0 }),
		discord: row.discord,
		github: row.github ?? '',
		linkedin: row.linkedin ?? ''
	};
	return {
		title: row.name,
		active: 'people' as const,
		today,
		zone: env.TIMEZONE,
		person,
		self,
		rolesOk,
		onBoard,
		boardHref: boardTopic ? `/handbook/${boardTopic.slug}#board` : '/handbook',
		canEdit: exec && (!isOwner(row) || isOwner(v)),
		canRemove: exec && !self && !isOwner(row) && (row.role !== 'exec' || rolesOk),
		open: foldDaily(tasks.filter((t) => t.status === 'open')),
		closed: tasks.filter((t) => t.status !== 'open'),
		meetings: meetings.map((m) => ({ id: m.id, title: labelMeeting(m), date: m.date, status: m.status })),
		memberships: memberships
			.filter((m) => exec || m.kind !== 'exec')
			.map(({ id, name, kind, is_lead, team_title, can_manage_page }) => ({
				id,
				name,
				kind,
				is_lead,
				team_title,
				can_manage_page
			})),
		shared: allShared.filter((t) => t.team_kind !== 'exec' || exec),
		writtenUpdates: writtenUpdates.map((u) => ({ ...u, meeting_title: labelMeeting({ title: u.meeting_title, all_leads: u.all_leads, kind: u.kind, team_name: u.team_name }) })),
		meetingMentions: meetingMentions.slice(0, 30),
		githubItems
	};
};

export const actions: Actions = {
	save: async ({ params, request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const person = await memberById(env.DB, id(params.id) ?? 0);
		if (!person) error(404, 'Not found');
		const back = `/people/${person.id}`;
		const form = await readForm(request);
		const name = str(form.name, 100);
		const email = str(form.email, 200).toLowerCase();
		// The role field is left out of the form for execs who can't change roles.
		const role: Role = form.role === undefined ? person.role : str(form.role) === 'exec' ? 'exec' : 'member';
		const title =
			form.titles_present === '1'
				? splitTitles(list(form.title).join(',')).join(', ').slice(0, 240)
				: form.title === undefined
					? person.title
					: splitTitles(str(form.title, 240)).join(', ').slice(0, 240);
		const active = str(form.active) === '1' ? 1 : 0;
		if (!name) redirect(303, `${back}?error=missing`);
		if (!isEmail(email)) redirect(303, `${back}?error=email`);
		if (person.id === v.id && (role !== 'exec' || !active)) redirect(303, `${back}?error=self`);
		if (isOwner(person) && !isOwner(v)) redirect(303, `${back}?error=owner`);
		if (!isOwner(v) && /\bpresident\b/i.test(title) && !/\bvice\s+president\b/i.test(title) && (!/\bpresident\b/i.test(person.title) || /\bvice\s+president\b/i.test(person.title))) {
			redirect(303, `${back}?error=owner`);
		}
		if (role !== person.role && !(await canManageRoles(env.DB, v))) redirect(303, `${back}?error=owner`);
		const clash = await memberByEmail(env.DB, email);
		if (clash && clash.id !== person.id) redirect(303, `${back}?error=exists`);
		const github =
			form.github === undefined
				? (person.github ?? '')
				: str(form.github, 100)
						.replace(/^@|^https?:\/\/(www\.)?github\.com\//i, '')
						.replace(/\/.*$/, '');
		if (github && !/^[A-Za-z0-9-]{1,39}$/.test(github)) redirect(303, `${back}?error=github`);
		const rawLinkedin = form.linkedin === undefined ? (person.linkedin ?? '') : str(form.linkedin, 300);
		const linkedin = rawLinkedin
			? /^https?:\/\//i.test(rawLinkedin)
				? rawLinkedin
				: `https://${rawLinkedin.replace(/^\/+/, '')}`
			: '';
		if (linkedin && !/^https?:\/\/([a-z0-9-]+\.)?linkedin\.com\//i.test(linkedin)) redirect(303, `${back}?error=url`);
		const major = form.major === undefined ? (person.major ?? '') : str(form.major, 120);
		const discord = form.discord === undefined ? (person.discord ?? '') : str(form.discord, 100);
		await run(
			env.DB,
			'UPDATE members SET name = ?, email = ?, role = ?, title = ?, major = ?, discord = ?, github = ?, linkedin = ?, active = ? WHERE id = ?',
			name,
			email,
			role,
			title,
			major,
			discord,
			github,
			linkedin,
			active,
			person.id
		);
		if (
			name !== person.name ||
			role !== person.role ||
			title !== (person.title ?? '') ||
			linkedin !== (person.linkedin ?? '') ||
			active !== person.active
		) {
			await rebuildWebsiteQuietly(env);
		}
		if (!active) await run(env.DB, 'DELETE FROM sessions WHERE member_id = ?', person.id);
		if (role !== person.role || active !== person.active || discord !== (person.discord ?? '')) {
			await syncDiscordRolesQuietly(env, person.id);
		}
		redirect(303, `${back}?ok=saved`);
	},
	remove: async ({ params, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/?error=forbidden');
		const person = await memberById(env.DB, id(params.id) ?? 0);
		if (!person) error(404, 'Not found');
		if (person.id === v.id) redirect(303, `/people/${person.id}?error=self`);
		if (isOwner(person)) redirect(303, `/people/${person.id}?error=owner`);
		if (person.role === 'exec' && !(await canManageRoles(env.DB, v))) redirect(303, `/people/${person.id}?error=owner`);
		if (person.discord) {
			await run(env.DB, 'UPDATE members SET active = 0 WHERE id = ?', person.id);
			await syncDiscordRolesQuietly(env, person.id);
		}
		await deletePerson(env.DB, person.id, v.id);
		await rebuildWebsiteQuietly(env);
		redirect(303, '/people?ok=deleted');
	}
};
