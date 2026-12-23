import { error, json } from '@sveltejs/kit';
import { formatVoteSummary, scopeLabel, statusLabel } from '$lib/decisions';
import { qualifiedMeetingTitle } from '$lib/meetings';
import { todayIn } from '$lib/dates';
import { canRunBusiness, isExec } from '$lib/perm';
import { all, BUSINESS_TEAM, MEETING_VISIBLE, visible } from '$lib/server/db';
import { listVisibleDecisions } from '$lib/server/decisions';
import { semanticSearchHub, syncHubEmbeddings, type EmbedKind } from '$lib/server/embeddings';
import { pagesFor as kbPagesFor } from '$lib/server/knowledge';
import { SECTIONS } from '$lib/server/site';
import { OUTREACH_LABEL } from '$lib/ui';
import type { RequestHandler } from './$types';

export type HubLinkItem = {
	kind: 'page' | 'person' | 'team' | 'subteam' | 'kb' | 'decision' | 'announcement' | 'github' | 'code' | 'discord' | 'task' | 'board' | 'meeting' | 'update' | 'email' | 'contact' | 'file';
	id: string;
	title: string;
	subtitle: string;
	href: string;
	semantic?: boolean;
};

const STOP = new Set('the a an of in on for to at by within inside about with from my our page tab section link task tasks todo todos item items'.split(' '));
const PAGE_STOP = new Set('the a an of in on for to within inside page tab link'.split(' '));
const INTENT: Record<string, HubLinkItem['kind'][]> = {
	task: ['task', 'board'], tasks: ['task', 'board'], todo: ['task', 'board'], todos: ['task', 'board'], action: ['task', 'board'], board: ['board', 'task'],
	outreach: ['page', 'contact'], crm: ['page', 'contact'], contact: ['contact', 'page'], contacts: ['contact', 'page'], grant: ['contact', 'page'], grants: ['contact', 'page'], sponsor: ['contact', 'page'], sponsors: ['contact', 'page'],
	page: ['page', 'kb'], tab: ['page'], email: ['email', 'page'], emails: ['email', 'page'], mail: ['email', 'page'], inbox: ['email', 'page'],
	meeting: ['meeting', 'page'], meetings: ['meeting', 'page'], file: ['file', 'page'], files: ['file', 'page'], photo: ['file', 'page'], photos: ['file', 'page'],
	doc: ['kb', 'page'], docs: ['kb', 'page'], handbook: ['kb', 'page'], kb: ['kb', 'page'],
	slide: ['kb', 'page'], slides: ['kb', 'page'], deck: ['kb', 'page'], presentation: ['kb', 'page'],
	decision: ['decision', 'page'], decisions: ['decision', 'page'], rule: ['decision', 'kb'], rules: ['decision', 'kb'], policy: ['decision', 'kb'],
	announcement: ['announcement', 'page'], announcements: ['announcement', 'page'],
	github: ['github', 'code', 'page'], pr: ['github'], prs: ['github'], pull: ['github'], issue: ['github'], issues: ['github'], repo: ['code', 'github'], code: ['code', 'github'], commit: ['code', 'github'], hive: ['code', 'github', 'kb', 'page'],
	discord: ['discord', 'page'], chat: ['discord'], channel: ['discord'], message: ['discord'], messages: ['discord'],
	person: ['person', 'page'], member: ['person', 'page'], members: ['person', 'page'], people: ['person', 'page']
};

const HUB_PAGES: { id: string; title: string; subtitle: string; href: string; kw: string; exec?: boolean; biz?: boolean }[] = [
	{ id: 'home', title: 'Home', subtitle: 'Dashboard & your tasks', href: '/', kw: 'home dashboard overview my tasks' },
	{ id: 'email', title: 'Email', subtitle: 'Shared club inbox', href: '/email', kw: 'email inbox mail sent open done messages', biz: true },
	{ id: 'email-new', title: 'New email', subtitle: 'Compose from team@agenticaiuw.com', href: '/email/new', kw: 'compose send new email broadcast newsletter', biz: true },
	{ id: 'meetings', title: 'Meetings / Events', subtitle: 'Club & team meetings', href: '/meetings', kw: 'meetings calendar schedule events agendas' },
	{ id: 'announcements', title: 'Announcements', subtitle: 'Club & team updates mirrored to Discord', href: '/announcements', kw: 'announcements updates discord news broadcast' },
	{ id: 'discord', title: 'Discord archive', subtitle: 'Synced Discord channels & message history', href: '/discord', kw: 'discord chat archive messages channels history logs' },
	{ id: 'github', title: 'GitHub', subtitle: 'Org repositories, source code, commits & PRs', href: '/github', kw: 'github code repos repositories commits pull requests issues source' },
	{ id: 'decisions', title: 'Decisions', subtitle: 'Club & team decisions in Knowledge base', href: '/handbook?tab=decisions', kw: 'decisions rules policy active votes governance' },
	{ id: 'handbook', title: 'Knowledge base', subtitle: 'Handbook, docs & website', href: '/handbook', kw: 'knowledge base handbook wiki docs documentation' },
	{ id: 'people', title: 'People', subtitle: 'Club roster', href: '/people', kw: 'people members roster directory board' },
	{ id: 'tasks', title: 'Tasks', subtitle: 'Personal & team tasks', href: '/tasks', kw: 'tasks todo action items' },
	{ id: 'photos', title: 'Photos', subtitle: 'Photo gallery & albums', href: '/photos', kw: 'photos pictures gallery images albums' },
	{ id: 'all-leads', title: 'All Leads', subtitle: 'Execs & team leads workspace', href: '/teams/leads', kw: 'all leads team heads leadership' },
	{ id: 'club-needs', title: 'Club Needs Survey', subtitle: 'Member tools & availability form', href: '/forms/club-needs', kw: 'club needs survey form api credits' },
	{ id: 'hive-iphone', title: 'Hive iPhone', subtitle: 'Register iPhone & install Hive iOS app', href: '/hive-iphone', kw: 'hive iphone ios udid install app' },
	{ id: 'history', title: 'Edit history', subtitle: 'Site-wide change log', href: '/history', kw: 'edit history audit log changes restore', exec: true },
	{ id: 'connect', title: 'Connect', subtitle: 'Connect MCP & agents', href: '/connect', kw: 'connect mcp api token claude cursor' },
	{ id: 'settings', title: 'Settings', subtitle: 'Account & profile settings', href: '/settings', kw: 'settings account profile' }
];

const TEAM_TABS = [
	{ key: 'contacts', label: OUTREACH_LABEL, kw: 'outreach grants contacts sponsors partners crm funding', biz: true },
	{ key: 'tasks', label: 'Tasks', kw: 'tasks board kanban unassigned backlog' },
	{ key: 'docs', label: 'Document', kw: 'docs document handbook wiki notes' },
	{ key: 'meetings', label: 'Meetings', kw: 'meetings schedule agendas' },
	{ key: 'files', label: 'Files', kw: 'files library photos uploads' },
	{ key: 'members', label: 'People', kw: 'members roster people leads' }
];

const matchesAll = (hay: string, toks: string[]) => !toks.length || toks.every((t) => hay.toLowerCase().includes(t));

function sqlAnd(tokens: string[], exprs: string[]) {
	if (!tokens.length) return { clause: '1=1', params: [] as string[] };
	return {
		clause: tokens.map(() => `(${exprs.map((e) => `lower(${e}) LIKE ?`).join(' OR ')})`).join(' AND '),
		params: tokens.flatMap((t) => exprs.map(() => `%${t}%`))
	};
}

export const GET: RequestHandler = async ({ url, locals: { env, viewer: v } }) => {
	const rawQ = (url.searchParams.get('q') ?? '').trim();
	const kind = (url.searchParams.get('kind') ?? 'all').trim();
	const useSemantic = url.searchParams.get('semantic') === '1';
	const cleaned = rawQ.toLowerCase().replace(/['’]s\b/g, '').replace(/[^\p{L}\p{N}@._/-]+/gu, ' ').trim();
	const rawTokens = cleaned ? cleaned.split(/\s+/).filter(Boolean) : [];
	const boost = new Set<HubLinkItem['kind']>();
	for (const tok of rawTokens) for (const k of INTENT[tok] ?? []) boost.add(k);
	const contentTokens = rawTokens.filter((t) => !STOP.has(t));
	const tokens = contentTokens.length ? contentTokens : rawTokens;
	const db = env.DB;
	const exec = isExec(v);
	const business = canRunBusiness(v);
	const teamJson = JSON.stringify([...v.teamIds]);
	const want = (k: HubLinkItem['kind']) => kind === 'all' || kind === k;
	const today = todayIn(env.TIMEZONE);

	const pSql = sqlAnd(tokens, exec ? ['name', 'email', 'title', 'major'] : ['name', 'title', 'major']);
	const stSql = sqlAnd(tokens, ['s.name', 't.name']);
	const tSql = sqlAnd(tokens, ['t.title', 'a.name', "COALESCE(tm.name, '')", "COALESCE(t.details, '')"]);
	const bClauses = tokens.map(() => `(lower(b.title) LIKE ? OR lower(COALESCE(b.details, '')) LIKE ? OR lower(tm.name) LIKE ? OR EXISTS (SELECT 1 FROM board_task_people bp JOIN members m ON m.id = bp.member_id WHERE bp.task_id = b.id AND lower(m.name) LIKE ?))`);
	const bParams = tokens.flatMap((t) => Array(4).fill(`%${t}%`));
	const mParams: (string | number)[] = [v.id];
	const mBind = (val: string | number) => `?${mParams.push(val)}`;
	const mClause = tokens.length
		? tokens.map((t) => `(lower(m.title) LIKE ${mBind(`%${t}%`)} OR lower(m.date) LIKE ${mBind(`%${t}%`)} OR lower(COALESCE(tm.name, '')) LIKE ${mBind(`%${t}%`)})`).join(' AND ')
		: '1=1';
	const mToday = mBind(today);
	const cClauses = tokens.map(() => `(lower(name) LIKE ? OR lower(organization) LIKE ? OR lower(scope) LIKE ? OR lower(kind) LIKE ? OR lower(status) LIKE ? OR lower(email) LIKE ? OR lower(outcome) LIKE ? OR lower(notes) LIKE ? OR EXISTS (SELECT 1 FROM outreach_people p WHERE p.outreach_id = outreach.id AND (lower(p.name) LIKE ? OR lower(p.role) LIKE ? OR lower(p.email) LIKE ?)))`);
	const cParams = tokens.flatMap((t) => Array(11).fill(`%${t}%`));
	const fSql = sqlAnd(tokens, ['f.name', 'f.folder', "COALESCE(f.photo_group, '')", "COALESCE(t.name, '')"]);
	const aSql = sqlAnd(tokens, ['a.title', 'a.body', "COALESCE(t.name, '')"]);
	const gSql = sqlAnd(tokens, ['g.title', 'g.repo', 'g.author_login', 'CAST(g.number AS TEXT)', 'g.body_snippet']);
	const cfSql = sqlAnd(tokens, ['f.repo', 'f.path', 'f.snippet']);
	const grSql = sqlAnd(tokens, ['r.full_name', 'r.description', 'r.language']);
	const dSql = sqlAnd(tokens, ['m.content', 'm.author_name', 'm.author_username', "COALESCE(c.name, '')"]);
	const eClauses = tokens.map(() => `(lower(t.subject) LIKE ? OR EXISTS (SELECT 1 FROM inbox_messages m WHERE m.thread_id = t.id AND (lower(m.from_name) LIKE ? OR lower(m.from_email) LIKE ? OR lower(m.to_emails) LIKE ? OR lower(m.cc_emails) LIKE ? OR lower(m.text) LIKE ?)))`);
	const eParams = tokens.flatMap((t) => Array(6).fill(`%${t}%`));

	const [allActiveTeams, people, subteams, kbPages, siteVarRows, tasks, boardTasks, meetings, emails, contacts, files, decisions, announcements, githubItems, githubRepos, githubFiles, discordMsgs, semanticHits] = await Promise.all([
		want('page') || want('team') ? all<{ id: number; name: string; kind: string; is_business: number }>(db, `SELECT id, name, kind, COALESCE(is_business, 0) AS is_business FROM teams WHERE archived = 0 ${exec ? '' : "AND kind != 'exec'"} ORDER BY name`).catch(() => []) : [],
		want('person') ? all<{ id: number; name: string; email: string; title: string }>(db, `SELECT id, name, email, COALESCE(title, '') AS title FROM members WHERE active = 1 AND ${pSql.clause} ORDER BY name LIMIT 8`, ...pSql.params).catch(() => []) : [],
		want('subteam') ? all<{ id: number; team_id: number; team_name: string; name: string }>(db, `SELECT s.id, s.team_id, t.name AS team_name, s.name FROM subteams s JOIN teams t ON t.id = s.team_id WHERE s.archived = 0 AND t.archived = 0 ${exec ? '' : "AND t.kind != 'exec'"} AND ${stSql.clause} ORDER BY t.name, s.name LIMIT 8`, ...stSql.params).catch(() => []) : [],
		want('kb') ? kbPagesFor(db, v).then((ps) => ps.filter((p) => matchesAll(`${p.title} ${p.slug} ${p.area ?? ''}`, tokens)).slice(0, 8)).catch(() => []) : [],
		want('kb') && tokens.length ? all<{ section: string; slug: string; title: string }>(db, `SELECT f.section, p.slug, p.title FROM kb_website_fields f JOIN kb_pages p ON p.id = f.page_id WHERE p.removed_at = ''`).catch(() => []) : [],
		want('task') ? all<{ id: number; title: string; assignee: string; due_date: string; status: string }>(db, `SELECT t.id, t.title, a.name AS assignee, t.due_date, t.status FROM tasks t JOIN members a ON a.id = t.assignee_id LEFT JOIN teams tm ON tm.id = t.team_id WHERE ${tokens.length ? "t.status != 'dropped'" : "t.status = 'open'"} AND ${tSql.clause} ${exec ? '' : 'AND (t.assignee_id = ? OR t.team_id IN (SELECT value FROM json_each(?)))'} ORDER BY CASE WHEN t.status = 'open' THEN 0 ELSE 1 END, CASE WHEN t.status = 'open' THEN t.due_date END ASC, t.due_date DESC, t.id DESC LIMIT ${kind === 'task' || boost.has('task') ? 16 : 8}`, ...tSql.params, ...(exec ? [] : [v.id, teamJson])).catch(() => []) : [],
		want('board') ? all<{ id: string; title: string; team_name: string; due_date: string; status: string; assignees: string }>(db, `SELECT b.id, b.title, tm.name AS team_name, b.due_date, b.status, COALESCE((SELECT group_concat(m.name, ', ') FROM board_task_people bp JOIN members m ON m.id = bp.member_id WHERE bp.task_id = b.id), '') AS assignees FROM board_tasks b JOIN teams tm ON tm.id = b.team_id WHERE ${tokens.length ? "b.status != 'dropped'" : "b.status != 'done' AND b.status != 'dropped'"} ${bClauses.length ? `AND ${bClauses.join(' AND ')}` : ''} ${exec ? '' : 'AND b.team_id IN (SELECT value FROM json_each(?))'} ORDER BY CASE WHEN b.status != 'done' THEN 0 ELSE 1 END, CASE WHEN b.status != 'done' THEN b.due_date END ASC, b.due_date DESC, b.created_at DESC LIMIT ${kind === 'board' || boost.has('board') ? 12 : 6}`, ...bParams, ...(exec ? [] : [teamJson])).catch(() => []) : [],
		want('meeting') ? all<{ id: number; title: string; date: string; all_leads: number; kind: string; team_name: string | null }>(db, `SELECT m.id, m.title, m.date, m.all_leads, m.kind, tm.name AS team_name FROM meetings m LEFT JOIN teams tm ON tm.id = m.team_id WHERE ${mClause} AND ${visible(v, MEETING_VISIBLE)} ORDER BY CASE WHEN m.date >= ${mToday} THEN 0 ELSE 1 END, CASE WHEN m.date >= ${mToday} THEN m.date END ASC, m.date DESC, m.id DESC LIMIT ${kind === 'meeting' ? 30 : 5}`, ...mParams).catch(() => []) : [],
		want('email') && business ? all<{ id: number; subject: string; last_at: string; first_at: string; sender: string }>(db, `SELECT t.id, t.subject, t.last_at, COALESCE((SELECT MIN(m.created_at) FROM inbox_messages m WHERE m.thread_id = t.id), t.last_at) AS first_at, COALESCE((SELECT COALESCE(NULLIF(m.from_name, ''), m.from_email) FROM inbox_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1), '') AS sender FROM inbox_threads t WHERE t.merged_into IS NULL ${eClauses.length ? `AND ${eClauses.join(' AND ')}` : ''} ORDER BY t.last_at DESC, t.id DESC LIMIT ${kind === 'email' ? 12 : 4}`, ...eParams).catch(() => []) : [],
		want('contact') && business ? all<{ id: number; name: string; organization: string; scope: string; kind: string; status: string; amount: string }>(db, `SELECT id, name, organization, scope, kind, status, amount FROM outreach ${cClauses.length ? `WHERE ${cClauses.join(' AND ')}` : ''} ORDER BY CASE WHEN priority = 'Focus' THEN 0 ELSE 1 END, updated_at DESC LIMIT ${kind === 'contact' || boost.has('contact') ? 12 : 8}`, ...cParams).catch(() => []) : [],
		want('file') ? all<{ key: string; name: string; folder: string; team_name: string | null }>(db, `SELECT f.key, f.name, f.folder, t.name AS team_name FROM club_files f LEFT JOIN teams t ON t.id = f.team_id WHERE f.removed_at = '' AND ${fSql.clause} ${exec ? '' : 'AND (f.team_id IS NULL OR f.team_id IN (SELECT value FROM json_each(?)))'} ORDER BY f.updated_at DESC LIMIT 8`, ...fSql.params, ...(exec ? [] : [teamJson])).catch(() => []) : [],
		want('decision') ? listVisibleDecisions(db, v, { status: 'all', limit: 60 }).then((rs) => rs.filter((d) => matchesAll(`${d.title} ${d.rule} ${d.rationale} ${d.team_name ?? ''} ${d.owner_name ?? ''} ${d.scope} ${d.status}`, tokens)).slice(0, kind === 'decision' || boost.has('decision') ? 16 : 6)).catch(() => []) : [],
		want('announcement') ? all<{ id: number; title: string; team_name: string | null; created_at: string }>(db, `SELECT a.id, a.title, t.name AS team_name, a.created_at FROM announcements a LEFT JOIN teams t ON t.id = a.team_id WHERE ${exec ? '1=1' : "(a.team_id IS NULL OR t.kind != 'exec')"} AND ${aSql.clause} ORDER BY a.pinned DESC, a.created_at DESC LIMIT ${kind === 'announcement' || boost.has('announcement') ? 12 : 5}`, ...aSql.params).catch(() => []) : [],
		want('github') ? all<{ repo: string; number: number; kind: string; title: string; state: string; author_login: string; html_url: string }>(db, `SELECT g.repo, g.number, g.kind, g.title, g.state, g.author_login, g.html_url FROM github_items g LEFT JOIN github_repos r ON r.full_name = g.repo WHERE ${exec ? '1=1' : 'COALESCE(r.private, 0) = 0'} AND ${gSql.clause} ORDER BY g.updated_at DESC LIMIT ${kind === 'github' || boost.has('github') ? 16 : 6}`, ...gSql.params).catch(() => []) : [],
		want('code') ? all<{ full_name: string; description: string; language: string }>(db, `SELECT r.full_name, r.description, r.language FROM github_repos r WHERE ${exec ? '1=1' : 'r.private = 0'} AND ${grSql.clause} ORDER BY r.pushed_at DESC LIMIT 6`, ...grSql.params).catch(() => []) : [],
		want('code') && tokens.length ? all<{ repo: string; path: string }>(db, `SELECT f.repo, f.path FROM github_files f LEFT JOIN github_repos r ON r.full_name = f.repo WHERE ${exec ? '1=1' : 'COALESCE(r.private, 0) = 0'} AND ${cfSql.clause} ORDER BY f.repo, f.path LIMIT ${kind === 'code' || boost.has('code') ? 14 : 6}`, ...cfSql.params).catch(() => []) : [],
		want('discord') && tokens.length ? all<{ id: string; channel_id: string; channel_name: string; author_name: string; content: string; created_at: string }>(db, `SELECT m.id, m.channel_id, COALESCE(c.name, m.channel_id) AS channel_name, m.author_name, m.content, m.created_at FROM discord_messages m LEFT JOIN discord_channels c ON c.id = m.channel_id WHERE m.deleted_at = '' ${exec ? '' : 'AND c.is_private = 0'} AND ${dSql.clause} ORDER BY m.created_at DESC LIMIT ${kind === 'discord' || boost.has('discord') ? 14 : 5}`, ...dSql.params).catch(() => []) : [],
		useSemantic && rawQ.length >= 2 && env.AI ? semanticSearchHub(env, v, rawQ.toLowerCase(), (kind as EmbedKind | 'all') || 'all', 10).catch(() => []) : []
	]);
	const teams = want('team') ? allActiveTeams.filter((t) => matchesAll(t.name, tokens)).slice(0, 8) : [];

	const matchedPages: HubLinkItem[] = [];
	if (want('page')) {
		const pageToks = rawTokens.filter((t) => !PAGE_STOP.has(t));
		const pToks = pageToks.length ? pageToks : tokens;
		for (const p of HUB_PAGES) {
			if ((p.exec && !exec) || (p.biz && !business)) continue;
			if (matchesAll(`${p.title} ${p.subtitle} ${p.kw}`, pToks)) matchedPages.push({ kind: 'page', id: `page:${p.id}`, title: p.title, subtitle: p.subtitle, href: p.href });
		}
		for (const tm of allActiveTeams) {
			const isBiz = !!tm.is_business || tm.name === BUSINESS_TEAM;
			for (const tb of TEAM_TABS) {
				if (tb.biz && !(isBiz && business)) continue;
				if (!pToks.length && !(isBiz && tb.key === 'contacts')) continue;
				if (matchesAll(`${tm.name} ${tb.label} ${tb.kw}`, pToks)) {
					matchedPages.push({ kind: 'page', id: `team:${tm.id}:${tb.key}`, title: `${tm.name} · ${tb.label}`, subtitle: tm.name, href: `/teams/${tm.id}?tab=${tb.key}` });
				}
			}
		}
	}

	const buckets: Record<HubLinkItem['kind'], HubLinkItem[]> = {
		page: matchedPages.slice(0, kind === 'page' ? 20 : 6),
		person: people.map((p) => ({ kind: 'person', id: String(p.id), title: p.name, subtitle: [p.title, exec ? p.email : ''].filter(Boolean).join(' · '), href: `/people/${p.id}` })),
		team: teams.map((t) => ({ kind: 'team', id: String(t.id), title: t.name, subtitle: t.kind === 'exec' ? 'Exec team' : 'Team', href: `/teams/${t.id}` })),
		subteam: subteams.map((s) => ({ kind: 'subteam', id: String(s.id), title: `${s.team_name} · ${s.name}`, subtitle: `Subteam of ${s.team_name}`, href: `/teams/${s.team_id}/subteams/${s.id}` })),
		contact: contacts.map((c) => ({ kind: 'contact', id: String(c.id), title: c.organization && c.name ? `${c.organization} (${c.name})` : c.organization || c.name, subtitle: [c.scope, c.kind, c.status, c.amount].filter(Boolean).join(' · ') || OUTREACH_LABEL, href: `/outreach/${c.id}` })),
		kb: [
			...(tokens.length && siteVarRows.length
				? SECTIONS.flatMap((sec) => {
						const mapped = siteVarRows.find((r) => r.section === sec.key);
						if (!mapped || !matchesAll(`${sec.key} ${sec.title} ${sec.where} ${sec.fields.map((f) => `${f.k} ${f.label}`).join(' ')}`, tokens)) return [];
						return [{ kind: 'kb' as const, id: `site:${sec.key}`, title: `${sec.title} (Website)`, subtitle: mapped.title, href: `/handbook/${mapped.slug}?edit#${sec.key}` }];
					})
				: []),
			...kbPages.map((k) => {
				const isTeamDoc = k.team_id != null;
				const isSlides = k.doc_kind === 'slides';
				const title = isTeamDoc && !/(document|doc|page)$/i.test(k.title.trim()) ? `${k.title} Team Document` : k.title;
				const subtitle = isSlides
					? `Slide deck${k.area ? ` · ${k.area}` : ''}`
					: isTeamDoc
						? 'Team document'
						: `Knowledge base${k.area ? ` · ${k.area}` : ''}`;
				return { kind: 'kb' as const, id: k.slug, title, subtitle, href: `/handbook/${k.slug}` };
			})
		],
		decision: decisions.map((d) => ({ kind: 'decision', id: String(d.id), title: d.title, subtitle: [statusLabel(d.status), scopeLabel(d), formatVoteSummary(d.vote_summary)].filter(Boolean).join(' · '), href: `/decisions/${d.id}` })),
		announcement: announcements.map((a) => ({ kind: 'announcement', id: String(a.id), title: a.title, subtitle: [a.team_name || 'Club', a.created_at.slice(0, 10)].join(' · '), href: `/announcements/${a.id}` })),
		github: githubItems.map((g) => ({ kind: 'github', id: `${g.repo}#${g.number}`, title: `${g.repo.split('/').pop()}#${g.number}: ${g.title}`, subtitle: [g.kind === 'pr' ? 'PR' : 'Issue', g.state, g.author_login ? `@${g.author_login}` : ''].filter(Boolean).join(' · '), href: g.html_url })),
		code: [
			...githubRepos.map((r) => ({ kind: 'code' as const, id: `repo:${r.full_name}`, title: r.full_name, subtitle: [r.language || 'Repository', r.description].filter(Boolean).join(' · '), href: `/github?repo=${encodeURIComponent(r.full_name)}` })),
			...githubFiles.map((f) => ({ kind: 'code' as const, id: `${f.repo}:${f.path}`, title: f.path, subtitle: f.repo, href: `/github?repo=${encodeURIComponent(f.repo)}&tab=code&path=${encodeURIComponent(f.path)}` }))
		],
		discord: discordMsgs.map((m) => ({ kind: 'discord', id: m.id, title: `#${m.channel_name} · ${m.author_name}`, subtitle: `${m.created_at.slice(0, 10)} · ${m.content.replace(/\s+/g, ' ').slice(0, 90)}`, href: `/discord?channel=${encodeURIComponent(m.channel_id)}#msg-${m.id}` })),
		task: tasks.map((t) => ({ kind: 'task', id: String(t.id), title: t.title, subtitle: `${t.assignee} · due ${t.due_date}${t.status === 'done' ? ' · Done' : ''}`, href: `/tasks/${t.id}` })),
		board: boardTasks.map((b) => ({ kind: 'board', id: b.id, title: b.title, subtitle: `${b.assignees ? `${b.team_name} · ${b.assignees}` : b.team_name} · due ${b.due_date}${b.status === 'done' ? ' · Done' : ''}`, href: `/board-tasks/${b.id}` })),
		meeting: meetings.map((m) => {
			const scope = m.all_leads ? 'All Leads' : m.kind === 'event' ? 'Club event' : (m.team_name ?? '');
			return { kind: 'meeting', id: String(m.id), title: qualifiedMeetingTitle(m.title, scope, !!m.all_leads), subtitle: m.date, href: `/meetings/${m.id}` };
		}),
		update: [],
		file: files.map((f) => ({ kind: 'file', id: f.key, title: f.name, subtitle: [f.team_name || 'Club file', f.folder].filter(Boolean).join(' · '), href: `/files/${encodeURIComponent(f.key)}` })),
		email: emails.map((e) => {
			const date = (e.first_at || e.last_at || '').slice(0, 10);
			return { kind: 'email', id: String(e.id), title: e.subject || '(no subject)', subtitle: [e.sender, date ? `Started ${date}` : ''].filter(Boolean).join(' · '), href: `/email/${e.id}` };
		})
	};

	const baseOrder: HubLinkItem['kind'][] = ['page', 'announcement', 'decision', 'contact', 'person', 'team', 'subteam', 'kb', 'code', 'github', 'discord', 'task', 'board', 'meeting', 'file', 'email', 'update'];
	const orderedKinds = [...baseOrder.filter((k) => boost.has(k)), ...baseOrder.filter((k) => !boost.has(k))];
	const items: HubLinkItem[] = [];
	const seen = new Set<string>();
	const push = (it: HubLinkItem) => {
		const k = `${it.kind}:${it.id}`;
		if (!seen.has(k)) seen.add(k), items.push(it);
	};
	for (const k of orderedKinds) for (const it of buckets[k]) push(it);
	for (const s of semanticHits) push({ kind: s.kind, id: s.id, title: s.title, subtitle: s.subtitle, href: s.href, semantic: true });
	return json({ items });
};

export const POST: RequestHandler = async ({ locals: { env, viewer: v } }) => {
	if (!isExec(v)) error(403, 'Forbidden');
	return json({ ok: true, ...(await syncHubEmbeddings(env, 120)) });
};
