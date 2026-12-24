import { error } from '@sveltejs/kit';
import { addDays } from '$lib/dates';
import { isExec } from '$lib/perm';
import { all, groupStats, MEETING_SELECT, TASK_SELECT } from '$lib/server/db';
import { listVisibleDecisions } from '$lib/server/decisions';
import { loadKbConfig } from '$lib/server/kb-structure';
import { backlinksFor, canEdit, commitLog, latestVersion, pageBySlug, valuesFromSections } from '$lib/server/knowledge';
import { clubNow, notOver } from '$lib/server/meetings';
import { ALL_LEADS_PATH, ALL_LEADS_SLUG, allLeadsRoster, onAllLeads, type TeamPageData, type TeamTab } from '$lib/server/teams';
import { siteFeed } from '$lib/server/website';
import { fillLive, hasLive } from '$lib/site';
import { foldDaily } from '$lib/tasks';
import type { LibraryItem, MeetingRow, RosterMember, TaskRow } from '$lib/types';
import type { PageServerLoad } from './$types';

const LEADS_TABS: TeamTab[] = ['docs', 'tasks', 'meetings', 'files', 'members', 'mentions'];

export const load: PageServerLoad = async ({ url, locals: { env, viewer: v } }) => {
	const db = env.DB;
	if (!(await onAllLeads(db, v))) error(404, 'Not found');
	const { date: today, time: nowTime } = clubNow(env.TIMEZONE);
	const q = (key: string) => url.searchParams.get(key) ?? '';
	const reqTab = q('tab') as TeamTab;
	const hasLib = ['library_type', 'library_person', 'library_creator', 'library_meeting', 'library_group'].some((k) => q(k));
	const tab: TeamTab = LEADS_TABS.includes(reqTab) ? reqTab : hasLib ? 'files' : 'docs';

	const [upcoming, recent, everyDay, rawRoster, page, decisions, library, teamDocs, backlinks, kbConfig] = await Promise.all([
		all<MeetingRow>(db, `${MEETING_SELECT} WHERE m.all_leads = 1 AND ${notOver('m', '?1', '?2')} ORDER BY m.date, m.time LIMIT 10`, today, nowTime),
		all<MeetingRow>(db, `${MEETING_SELECT} WHERE m.all_leads = 1 AND NOT ${notOver('m', '?1', '?2')} ORDER BY m.date DESC, m.time DESC LIMIT 5`, today, nowTime),
		all<TaskRow>(
			db,
			`${TASK_SELECT} WHERE (t.all_leads = 1 OR t.meeting_id IN (SELECT id FROM meetings WHERE all_leads = 1)) AND (t.status = 'open' OR t.completed_at >= ?1) ORDER BY t.due_date, t.id LIMIT 300`,
			addDays(today, -30)
		).catch(() =>
			all<TaskRow>(
				db,
				`${TASK_SELECT} WHERE t.meeting_id IN (SELECT id FROM meetings WHERE all_leads = 1) AND (t.status = 'open' OR t.completed_at >= ?1) ORDER BY t.due_date, t.id LIMIT 300`,
				addDays(today, -30)
			)
		),
		allLeadsRoster(db),
		pageBySlug(db, ALL_LEADS_SLUG),
		listVisibleDecisions(db, v, { status: 'active', scope: 'all_leads', limit: 25 }),
		all<LibraryItem>(
			db,
			`SELECT f.id, m.id AS meeting_id, m.title AS meeting_title, m.created_by AS creator_id, creator.name AS creator_name, f.author_id, author.name AS author_name, COALESCE(f.display_name, f.name) AS name, f.name AS original_name, NULL AS url FROM meeting_attachments f JOIN meetings m ON m.id = f.meeting_id LEFT JOIN members creator ON creator.id = m.created_by LEFT JOIN members author ON author.id = f.author_id WHERE f.removed = 0 AND m.all_leads = 1
			 UNION ALL SELECT l.id, m.id, m.title, m.created_by, creator.name, l.author_id, author.name, l.name, l.name, l.url FROM meeting_library_links l JOIN meetings m ON m.id = l.meeting_id LEFT JOIN members creator ON creator.id = m.created_by LEFT JOIN members author ON author.id = l.author_id WHERE l.removed = 0 AND m.all_leads = 1
			 ORDER BY 3 COLLATE NOCASE, 8 COLLATE NOCASE`
		).catch(() => []),
		all<{ id: number; slug: string; title: string; audience: 'members' | 'execs'; doc_kind: 'doc' | 'slides'; created_at: string; slide_count: number; edited_at: string | null }>(
			db,
			`SELECT p.id, p.slug, p.title, p.audience, p.doc_kind, p.created_at,
			        (SELECT count(*) FROM meeting_slides WHERE kb_page_id = p.id) AS slide_count,
			        (SELECT max(edited_at) FROM kb_versions WHERE page_id = p.id) AS edited_at
			 FROM kb_pages p
			 WHERE p.removed_at = '' AND lower(p.area) = 'all leads' AND p.slug != ?1 AND (p.audience = 'members' OR ?2)
			 ORDER BY p.doc_kind = 'slides' DESC, p.sort, p.title COLLATE NOCASE`,
			ALL_LEADS_SLUG,
			isExec(v) ? 1 : 0
		).catch(() => []),
		backlinksFor(db, v, ALL_LEADS_PATH),
		loadKbConfig(db).catch(() => null)
	]);

	const legacy = foldDaily(everyDay);
	const [latest, pageEditable, commits, groups] = await Promise.all([
		page ? latestVersion(db, page.id) : null,
		page ? canEdit(db, v, page) : isExec(v),
		page ? commitLog(db, env.APP_SECRET, page.id) : [],
		groupStats(db, legacy)
	]);
	const body = latest?.body ?? '';
	const live = hasLive(body) ? valuesFromSections((await siteFeed(db)).sections) : {};
	const members: RosterMember[] = rawRoster.map((m) => ({
		id: m.id, name: m.name, email: '', role: m.role, available_hours: m.available_hours,
		is_lead: m.role === 'exec' ? 0 : 1, title: m.leads, can_manage_page: 0
	}));

	const teamData: TeamPageData = {
		title: 'All Leads', active: 'teams', zone: env.TIMEZONE, today, root: ALL_LEADS_PATH,
		back: `${ALL_LEADS_PATH}?tab=${tab}`, tab,
		team: { id: 0, name: 'All Leads', kind: 'project', archived: 0, discord_url: '', github_url: '', cal_url: '' },
		about: page
			? {
					bookings: [], k: '', line: '', goals: [], code: [], goalsLabel: 'Goals', codeLabel: 'Code', repoHref: '',
					overviewInDocument: false, website: false, canEditWebsite: false,
					page: { id: page.id, slug: page.slug, title: page.title, body: hasLive(body) ? fillLive(body, live) : body, rawBody: pageEditable ? body : '', latestId: latest?.id ?? 0, edited_at: latest?.edited_at ?? null, editor: latest?.name ?? null },
					live, commits, pageEditable
				}
			: null,
		members, availablePeople: [], canAddMember: false, subteams: [], selected: null, selectedIds: [], subRoster: [],
		editable: false, manager: isExec(v), canCreate: true, canUploadFile: false, onTeam: true,
		tasks: [], legacy, groups, teamFiles: [], teamFolders: [], activeFolder: '', library, teamDocs, kbAreas: kbConfig?.sectionOrder ?? ['Project & teams'],
		libraryFilters: { type: q('library_type'), person: q('library_person'), creator: q('library_creator'), meeting: q('library_meeting'), group: q('library_group') },
		upcoming, recent, decisions, githubItems: [], contacts: null, clubNeedsSurvey: null, signups: [], resources: [],
		due: addDays(today, 7), assignedPeople: new Set(), assignedSubteams: new Set()
	};

	return { ...teamData, backlinks };
};
