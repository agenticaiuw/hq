import { formatDate } from '../dates.ts';
import { docTabsToMarkdown, docToPlainText, isRichHtml } from '../doc-html.ts';
import { qualifiedMeetingTitle } from '../meetings.ts';
import { isExec } from '../perm.ts';
import { diffHunks, diffLines, fillLive, hasLive, type DiffHunk, type Live } from '../site.ts';
import type { Viewer } from '../types.ts';
import { all, first, MEETING_VISIBLE, nowIso, run, visible } from './db.ts';

export type Audience = 'members' | 'execs';
export type DocKind = 'doc' | 'slides';
export type KbPage = {
	id: number;
	slug: string;
	title: string;
	area: string;
	team_id: number | null;
	audience: Audience;
	sort: number;
	has_social_calendar?: number;
	created_by?: number | null;
	doc_kind?: DocKind;
	owner_team_id?: number | null;
};
export type KbVersion = { id: number; body: string; edited_at: string; note: string; name: string | null };
export type CommitStatus = 'verified' | 'legacy' | 'invalid';
export type CommitEntry = { id: number; shortHash: string; commitHash: string; parentHash: string; status: CommitStatus; edited_at: string; edited_by: number | null; name: string | null; note: string; added: number; removed: number; hunks: DiffHunk[] };
export type CommitResult = { ok: true; id: number; commitHash: string } | { ok: false; reason: 'stale' };

const PAGE = 'SELECT id, slug, title, area, team_id, audience, sort, has_social_calendar, created_by, doc_kind, owner_team_id FROM kb_pages';
const PAGE_MID = 'SELECT id, slug, title, area, team_id, audience, sort, has_social_calendar, created_by FROM kb_pages';
const PAGE_FALLBACK = 'SELECT id, slug, title, area, team_id, audience, sort FROM kb_pages';
const VERSION = 'SELECT v.id, v.body, v.edited_at, v.note, m.name FROM kb_versions v LEFT JOIN members m ON m.id = v.edited_by';
const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export const canRead = (v: Viewer, p: Pick<KbPage, 'audience'>) => p.audience === 'members' || isExec(v);
export const pagesFor = (db: D1Database, v: Viewer) =>
	all<KbPage & { team_name: string | null; edited_at: string | null; slide_count?: number }>(
		db,
		"SELECT p.id, p.slug, p.title, p.area, p.team_id, p.audience, p.sort, p.doc_kind, p.owner_team_id, t.name AS team_name, (SELECT max(edited_at) FROM kb_versions WHERE page_id = p.id) AS edited_at, (SELECT count(*) FROM meeting_slides WHERE kb_page_id = p.id) AS slide_count FROM kb_pages p LEFT JOIN teams t ON t.id = COALESCE(p.team_id, p.owner_team_id) WHERE p.removed_at = '' AND (p.audience = 'members' OR ?1) AND (p.team_id IS NULL OR (t.archived = 0 AND (t.kind != 'exec' OR ?1))) ORDER BY p.sort, p.title",
		isExec(v) ? 1 : 0
	).catch(() =>
		all<KbPage & { team_name: string | null; edited_at: string | null; slide_count?: number }>(
			db,
			"SELECT p.id, p.slug, p.title, p.area, p.team_id, p.audience, p.sort, t.name AS team_name, (SELECT max(edited_at) FROM kb_versions WHERE page_id = p.id) AS edited_at FROM kb_pages p LEFT JOIN teams t ON t.id = p.team_id WHERE p.removed_at = '' AND (p.audience = 'members' OR ?1) AND (p.team_id IS NULL OR (t.archived = 0 AND (t.kind != 'exec' OR ?1))) ORDER BY p.sort, p.title",
			isExec(v) ? 1 : 0
		)
	);

export const teamDocuments = (db: D1Database, v: Viewer, teamId: number) =>
	all<{ id: number; slug: string; title: string; doc_kind: DocKind; audience: Audience; created_at: string; edited_at: string | null; slide_count: number }>(
		db,
		`SELECT p.id, p.slug, p.title, COALESCE(p.doc_kind, 'doc') AS doc_kind, p.audience, p.created_at,
		        (SELECT max(edited_at) FROM kb_versions WHERE page_id = p.id) AS edited_at,
		        (SELECT count(*) FROM meeting_slides WHERE kb_page_id = p.id) AS slide_count
		 FROM kb_pages p
		 WHERE p.owner_team_id = ?1 AND p.removed_at = '' AND (p.audience = 'members' OR ?2)
		 ORDER BY COALESCE((SELECT max(edited_at) FROM kb_versions WHERE page_id = p.id), p.created_at) DESC, p.title COLLATE NOCASE`,
		teamId,
		isExec(v) ? 1 : 0
	).catch(() => []);

const pageWhere = (db: D1Database, col: string, val: string | number) =>
	first<KbPage>(db, `${PAGE} WHERE ${col} = ? AND removed_at = ''`, val)
		.catch(() => first<KbPage>(db, `${PAGE_MID} WHERE ${col} = ? AND removed_at = ''`, val))
		.catch(() => first<KbPage>(db, `${PAGE_FALLBACK} WHERE ${col} = ? AND removed_at = ''`, val));
export const pageBySlug = (db: D1Database, slug: string) => pageWhere(db, 'slug', slug);
export const teamPage = (db: D1Database, teamId: number) => pageWhere(db, 'team_id', teamId);

export const socialCalendarSlug = async (db: D1Database) =>
	(await first<{ slug: string }>(db, "SELECT slug FROM kb_pages WHERE has_social_calendar = 1 AND removed_at = '' LIMIT 1").catch(() => null))?.slug ?? 'business';
export const latestVersion = (db: D1Database, pageId: number) => first<KbVersion>(db, `${VERSION} WHERE v.page_id = ? ORDER BY v.id DESC LIMIT 1`, pageId);
export const versionById = (db: D1Database, pageId: number, id: number) => first<KbVersion>(db, `${VERSION} WHERE v.page_id = ? AND v.id = ?`, pageId, id);

export async function canEdit(db: D1Database, v: Viewer, p: Pick<KbPage, 'team_id' | 'audience' | 'created_by' | 'owner_team_id'>) {
	if (isExec(v)) return true;
	if (p.audience !== 'members') return false;
	if (p.created_by != null && p.created_by === v.id) return true;
	if (p.owner_team_id != null && (v.teamIds.has(p.owner_team_id) || v.leadOf.has(p.owner_team_id))) return true;
	if (p.team_id == null) return false;
	if (v.leadOf.has(p.team_id)) return true;
	if (v.canManagePageTeamIds) return v.canManagePageTeamIds.has(p.team_id);
	return !!(await first(db, 'SELECT 1 FROM team_members WHERE team_id = ? AND member_id = ? AND can_manage_page = 1', p.team_id, v.id));
}

export const slugify = (title: string) => title.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'page';

export async function freeSlug(db: D1Database, title: string) {
	const base = slugify(title);
	for (let n = 1; ; n++) {
		const slug = n === 1 ? base : `${base}-${n}`;
		if (!['constitution', 'new', 'structure'].includes(slug) && !(await first(db, 'SELECT 1 FROM kb_pages WHERE slug = ?', slug))) return slug;
	}
}

export async function createPage(
	db: D1Database,
	v: Viewer,
	page: { title: string; area: string; audience: Audience; team_id?: number | null; owner_team_id?: number | null; doc_kind?: DocKind; body?: string }
) {
	const slug = await freeSlug(db, page.title);
	const sort = (await first<{ n: number }>(db, 'SELECT coalesce(max(sort), 0) + 10 AS n FROM kb_pages'))?.n ?? 10;
	const docKind: DocKind = page.doc_kind === 'slides' ? 'slides' : 'doc';
	const ownerTeamId = page.owner_team_id ?? null;
	let pageId = 0;
	try {
		const res = await run(
			db,
			'INSERT INTO kb_pages (slug, title, area, team_id, audience, sort, created_by, doc_kind, owner_team_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
			slug, page.title, page.area, page.team_id ?? null, page.audience, sort, v.id, docKind, ownerTeamId
		);
		pageId = Number(res.meta.last_row_id ?? 0);
	} catch {
		const res = await run(
			db,
			'INSERT INTO kb_pages (slug, title, area, team_id, audience, sort, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
			slug, page.title, page.area, page.team_id ?? null, page.audience, sort, v.id
		);
		pageId = Number(res.meta.last_row_id ?? 0);
	}
	if (page.body && pageId) await run(db, 'INSERT INTO kb_versions (page_id, body, edited_by) VALUES (?, ?, ?)', pageId, page.body, v.id);
	return slug;
}

export type StructureMember = { id: number; name: string; role: string; is_lead: number; title: string; club_title?: string; is_owner?: number };
export type StructureSubteam = { id: number; name: string; description: string; archived?: number };

export function formatTeamStructureMarkdown(
	kind: string,
	members: StructureMember[],
	subteams: StructureSubteam[],
	subRoster: { subteam_id: number; member_id: number }[]
): string {
	if (kind === 'exec') {
		if (!members.length) return '';
		const sorted = [...members].sort(
			(a, b) =>
				Number(!!b.is_owner) - Number(!!a.is_owner) ||
				Number(/vice president/i.test(b.club_title || b.title)) - Number(/vice president/i.test(a.club_title || a.title)) ||
				a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
		);
		const lines = sorted.map((m) => {
			const ttl = (m.club_title || m.title || '').trim();
			return ttl ? `- **${m.name}** — ${ttl}` : `- **${m.name}**`;
		});
		return `## Executive Board\n\n${lines.join('\n')}`;
	}
	const active = subteams.filter((s) => !s.archived);
	if (!active.length) return '';
	const blocks = active.map((s) => {
		const assigned = members.filter((m) => subRoster.some((r) => r.subteam_id === s.id && r.member_id === m.id));
		const leads = assigned.filter((m) => !!m.is_lead);
		const others = assigned.filter((m) => !m.is_lead);
		const peopleParts = [
			leads.length ? `${leads.length === 1 ? 'Lead' : 'Leads'}: ${leads.map((m) => m.name).join(', ')}` : '',
			others.length ? `Members: ${others.map((m) => m.name).join(', ')}` : ''
		].filter(Boolean);
		const head = peopleParts.length ? `### ${s.name} (${peopleParts.join(' · ')})` : `### ${s.name}`;
		return s.description.trim() ? `${head}\n${s.description.trim()}` : head;
	});
	return `## Subteams\n\n${blocks.join('\n\n')}`;
}

export async function knowledgeText(db: D1Database, exec: boolean, values: (db: D1Database) => Promise<Live> = async () => ({})) {
	const rows = await all<{ title: string; area: string; audience: Audience; body: string | null; team_id: number | null; team_kind: string | null }>(db, "SELECT p.title, p.area, p.audience, p.team_id, t.kind AS team_kind, (SELECT body FROM kb_versions WHERE page_id = p.id ORDER BY id DESC LIMIT 1) AS body FROM kb_pages p LEFT JOIN teams t ON t.id = p.team_id WHERE p.removed_at = '' AND (p.audience = 'members' OR ?1) AND (p.team_id IS NULL OR (t.archived = 0 AND (t.kind != 'exec' OR ?1))) ORDER BY p.sort, p.title", exec ? 1 : 0);
	const teamIds = rows.map((r) => r.team_id).filter((id): id is number => id != null);
	const [live, teamMembers, allSubteams, allSubRoster] = await Promise.all([
		rows.some((r) => hasLive(r.body) || r.team_id != null) ? values(db) : Promise.resolve({} as Live),
		teamIds.length
			? all<StructureMember & { team_id: number }>(db, "SELECT tm.team_id, m.id, m.name, m.role, tm.is_lead, tm.title, COALESCE(m.title, '') AS club_title FROM team_members tm JOIN members m ON m.id = tm.member_id WHERE m.active = 1 ORDER BY m.role = 'exec' DESC, tm.is_lead DESC, m.name COLLATE NOCASE").catch(() => [])
			: Promise.resolve([]),
		teamIds.length
			? all<StructureSubteam & { team_id: number }>(db, 'SELECT id, team_id, name, description, archived FROM subteams WHERE archived = 0 ORDER BY name COLLATE NOCASE').catch(() => [])
			: Promise.resolve([]),
		teamIds.length
			? all<{ team_id: number; subteam_id: number; member_id: number }>(db, 'SELECT team_id, subteam_id, member_id FROM subteam_members').catch(() => [])
			: Promise.resolve([])
	]);
	return rows.map((r) => {
		const raw = docTabsToMarkdown(r.body?.trim() ?? '');
		const overview = r.team_id != null && !raw.includes(`{{team_overview:${r.team_id}}}`) ? (live[`team_overview:${r.team_id}`] ?? '') : '';
		const structure = r.team_id != null
			? formatTeamStructureMarkdown(
				r.team_kind ?? 'project',
				teamMembers.filter((m) => m.team_id === r.team_id),
				allSubteams.filter((s) => s.team_id === r.team_id),
				allSubRoster.filter((s) => s.team_id === r.team_id)
			)
			: '';
		const content = [overview, raw ? fillLive(raw, live) : '', structure].filter(Boolean).join('\n\n');
		return content ? `# ${r.title}${r.audience === 'execs' ? ' (execs only)' : ''}\n${r.area ? `Section: ${r.area}\n` : ''}\n${content}` : '';
	}).filter(Boolean).join('\n\n');
}

export const computeCommitHash = async (i: { pageId: number; parentHash: string; editedBy: number | null; editedAt: string; note: string; body: string }) =>
	hex(await crypto.subtle.digest('SHA-256', enc.encode(['kb-commit-v1', String(i.pageId), i.parentHash, String(i.editedBy ?? 0), i.editedAt, i.note, i.body].join('\n\0\n'))));

export async function signCommit(secret: string, commitHash: string, editedBy: number | null, editedAt: string) {
	const key = await crypto.subtle.importKey('raw', enc.encode(secret || 'dev-secret'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return hex(await crypto.subtle.sign('HMAC', key, enc.encode(`kb-sig-v1:${commitHash}:${editedBy ?? 0}:${editedAt}`)));
}

export async function checkCommit(row: { commit_hash: string; parent_hash: string; signature: string; edited_by: number | null; edited_at: string }, expectedParent: string, expectedHash: string, secret: string): Promise<CommitStatus> {
	if (!row.commit_hash && !row.signature) return 'legacy';
	if (row.parent_hash !== expectedParent || expectedHash !== row.commit_hash) return 'invalid';
	return (await signCommit(secret, row.commit_hash, row.edited_by, row.edited_at)) === row.signature ? 'verified' : 'invalid';
}

export const latestCommit = (db: D1Database, pageId: number) => first<{ id: number; commit_hash: string }>(db, 'SELECT id, commit_hash FROM kb_versions WHERE page_id = ? ORDER BY id DESC LIMIT 1', pageId);

export async function commitRevision(db: D1Database, secret: string, input: { pageId: number; body: string; editedBy: number; note: string; expectedLatestId?: number | null }): Promise<CommitResult> {
	const latest = await latestCommit(db, input.pageId);
	if (input.expectedLatestId !== undefined && (latest?.id ?? 0) !== (input.expectedLatestId ?? 0)) return { ok: false, reason: 'stale' };
	const parentHash = latest?.commit_hash ?? '', editedAt = nowIso();
	const commitHash = await computeCommitHash({ pageId: input.pageId, parentHash, editedBy: input.editedBy, editedAt, note: input.note, body: input.body });
	const signature = await signCommit(secret, commitHash, input.editedBy, editedAt);
	const saved = await first<{ id: number }>(
		db, 'INSERT INTO kb_revisions (page_id, body, edited_by, edited_at, note, commit_hash, parent_hash, signature) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE (SELECT max(id) FROM kb_versions WHERE page_id = ?1) IS ?9 RETURNING id',
		input.pageId, input.body, input.editedBy, editedAt, input.note, commitHash, parentHash, signature, latest?.id ?? null
	);
	return saved ? { ok: true, id: saved.id, commitHash } : { ok: false, reason: 'stale' };
}

export async function commitLog(db: D1Database, secret: string, pageId: number, limit = 30): Promise<CommitEntry[]> {
	type Row = { id: number; page_id: number; body: string; edited_by: number | null; edited_at: string; note: string; commit_hash: string; parent_hash: string; signature: string; name: string | null };
	const rows = await all<Row>(db, 'SELECT v.id, v.page_id, v.body, v.edited_by, v.edited_at, v.note, v.commit_hash, v.parent_hash, v.signature, m.name FROM kb_revisions v LEFT JOIN members m ON m.id = v.edited_by WHERE v.page_id = ? AND v.public_key IS NULL AND v.social_post_id IS NULL ORDER BY v.id DESC LIMIT ?', pageId, limit + 1);
	return Promise.all(rows.slice(0, limit).map(async (row, idx) => {
		const prev = rows[idx + 1] ?? null;
		const expectedHash = await computeCommitHash({ pageId: row.page_id, parentHash: row.parent_hash, editedBy: row.edited_by, editedAt: row.edited_at, note: row.note, body: row.body });
		const status = await checkCommit(row, prev?.commit_hash ?? '', expectedHash, secret), { added, removed, lines } = diffLines(prev?.body ?? '', row.body);
		return { id: row.id, shortHash: row.commit_hash ? row.commit_hash.slice(0, 7) : `r${row.id}`, commitHash: row.commit_hash, parentHash: row.parent_hash, status, edited_at: row.edited_at, edited_by: row.edited_by, name: row.name, note: row.note, added, removed, hunks: diffHunks(lines) };
	}));
}

export function factText(value: unknown) {
	const facts = new Map<string, number>(), add = (fact: string) => facts.set(fact, (facts.get(fact) ?? 0) + 1);
	const visit = (v: unknown) => {
		if (v && typeof v === 'object') return void Object.values(v).forEach(visit);
		if (typeof v !== 'string') return;
		const clean = v.replace(/\{\{[^}]+\}\}/g, ' ').replace(/https?:\/\/[^\s)\]"<>]+/gi, (u) => (add(u.replace(/[.,;!]+$/, '').replace(/\/$/, '')), ' ')).replace(/\[[^\]]*\]\(\/[^)]*\)/g, ' ');
		for (const sentence of clean.split(/(?<=[.!?])\s+|\n/g)) {
			const text = sentence.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
			if (text.length >= 45 && text.split(' ').length >= 7) add(text);
		}
	};
	visit(value);
	return facts;
}

export async function repeatedSource(db: D1Database, slug: string, section: string | null, previous: unknown, proposed: unknown, seeExec: boolean, opts?: { ignoreTeamId?: number | null }) {
	const before = factText(previous), added = new Set<string>();
	for (const [fact, count] of factText(proposed)) {
		if (count <= (before.get(fact) ?? 0)) continue;
		if (count > 1) return { title: 'this topic', href: `/handbook/${slug}${section ? `#${section}` : ''}`, fact };
		added.add(fact);
	}
	if (!added.size) return null;
	const ignoreTeamId = opts?.ignoreTeamId ?? null;
	const rows = await all<{ slug: string; title: string; team_id: number | null; section: string | null; body: string }>(
		db,
		`SELECT p.slug,p.title,p.team_id,r.public_key AS section,r.body FROM kb_revisions r JOIN kb_pages p ON p.id=r.page_id LEFT JOIN teams t ON p.team_id=t.id
		 WHERE r.social_post_id IS NULL AND (
			(r.public_key IS NULL AND p.removed_at='' AND (p.audience='members' OR ?1) AND (t.id IS NULL OR (t.archived=0 AND (t.kind!='exec' OR ?1))) AND r.id=(SELECT max(v.id) FROM kb_revisions v WHERE v.page_id=p.id AND v.social_post_id IS NULL AND v.public_key IS NULL))
			OR (r.public_key IS NOT NULL AND (r.public_key='teams' OR EXISTS (SELECT 1 FROM kb_website_fields f WHERE f.section=r.public_key)) AND r.id=(SELECT max(v.id) FROM kb_revisions v WHERE v.public_key=r.public_key))
		 )`,
		seeExec ? 1 : 0
	);
	for (const row of rows) {
		if ((section && row.section === section) || (!section && row.slug === slug && row.section === null)) continue;
		if (ignoreTeamId != null && row.section === null && row.team_id === ignoreTeamId) continue;
		let parsed: unknown = row.section ? JSON.parse(row.body) : row.body;
		if (ignoreTeamId != null && row.section === 'teams' && parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).items)) {
			const obj = parsed as Record<string, unknown>;
			parsed = { ...obj, items: (obj.items as Record<string, unknown>[]).filter((it) => Number(it?.team) !== ignoreTeamId) };
		}
		for (const fact of factText(parsed).keys()) {
			if (added.has(fact)) return row.section === 'teams' ? { title: 'the Teams website page', href: '/teams', fact } : { title: row.title, href: `/handbook/${row.slug}${row.section ? `#${row.section}` : ''}`, fact };
		}
	}
	return null;
}

export function valuesFromSections(sections: Record<string, Record<string, unknown>>): Live {
	const s = (x: unknown) => (typeof x === 'string' ? x.trim() : typeof x === 'number' ? String(x) : '');
	const arr = (x: unknown) => (Array.isArray(x) ? x.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object') : []);
	const join = (xs: string[]) => (xs.length <= 2 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
	const bullets = (xs: string[]) => xs.filter(Boolean).map((x) => `- ${x}`).join('\n');
	const { club, links, stats, board, project, press } = sections, members = arr(board.members);
	const teams = arr(sections.teams.items).map((t) => ({ name: s(t.name), line: s(t.line), heads: Array.isArray(t.heads) ? t.heads.map(s).filter(Boolean) : [] }));
	const headed = (t: (typeof teams)[number]) => (t.heads.length ? `${t.name} (headed by ${join(t.heads)})` : t.name);
	const outlets = arr(links.social).map((i) => s(i.name)).filter(Boolean), pressDate = new Date(`${s(press?.date)}T12:00:00Z`);
	const live: Live = {
		social_channels: outlets.length ? `Follow the club on ${join(outlets)}.` : 'See the club contact information below.',
		hive_repo: s(project.repoHref), press_url: s(press?.href),
		press_story: [s(press?.name), Number.isNaN(pressDate.getTime()) ? '' : pressDate.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }), s(press?.headline)].filter(Boolean).join(' · '),
		partnerships: s(sections.partners?.lede), join_eligibility: s(sections.join.eligibility), vision: s(sections.vision.text), join_steps: s(sections.join.lede),
		club: s(club.name), short_name: s(club.shortName), university: s(club.university), founded: s(club.founded), motto: s(club.motto), email: s(links.email),
		board: bullets(members.map((m) => `${s(m.name)}: ${s(m.title)}${s(m.leads) ? `, heads ${s(m.leads)}` : ''}`)),
		board_sentence: join(members.map((m) => `${s(m.name)} (${s(m.title)}, heads the ${s(m.leads)} team)`)),
		teams: bullets(teams.map((t) => `**${headed(t)}:** ${t.line}`)), teams_sentence: join(teams.map(headed)),
		stats_sentence: join(arr(stats.items).map((i) => `${i.approx ? 'nearly ' : ''}${s(i.n)} ${s(i.prose)}`)),
		hive_goal: s(project.goal), hive_semester: bullets(Array.isArray(project.semester) ? project.semester.map(s) : [])
	};
	for (const t of arr(sections.teams.items)) {
		const goals = Array.isArray(t.goals) ? bullets(t.goals.map(s)) : '';
		live[`team_overview:${t.team}`] = [s(t.line), goals && `## ${s(sections.teams.goalsLabel) || 'Goals'}\n\n${goals}`].filter(Boolean).join('\n\n');
	}
	for (const st of arr(stats.items)) if (s(st.key)) live[`stat:${s(st.key).toLowerCase()}`] = s(st.n);
	for (const so of arr(links.social)) if (s(so.name)) live[`social:${s(so.name).toLowerCase()}`] = s(so.href);
	return live;
}

export type Backlink = { kind: 'meeting' | 'kb'; title: string; subtitle: string; href: string; snippet: string };

export async function backlinksFor(db: D1Database, v: Viewer, targetPath: string, excludeMeetingId?: number): Promise<Backlink[]> {
	const token = `(${targetPath})`, hrefToken = `href="${targetPath}"`, like = `%${token}%`, hrefLike = `%${hrefToken}%`, exec = isExec(v);
	const [meetings, updates, kbPages] = await Promise.all([
		all<{ id: number; title: string; date: string; all_leads: number; kind: string; team_name: string | null; agenda: string; notes: string }>(db, `SELECT m.id, m.title, m.date, m.all_leads, m.kind, tm.name AS team_name, m.agenda, m.notes FROM meetings m LEFT JOIN teams tm ON tm.id = m.team_id WHERE (m.agenda LIKE ?2 OR m.notes LIKE ?2 OR m.agenda LIKE ?3 OR m.notes LIKE ?3) AND ${visible(v, MEETING_VISIBLE)} ORDER BY m.date DESC, m.id DESC LIMIT 20`, v.id, like, hrefLike).catch(() => []),
		all<{ meeting_id: number; meeting_title: string; meeting_date: string; all_leads: number; kind: string; team_name: string | null; author: string; body: string }>(db, `SELECT m.id AS meeting_id, m.title AS meeting_title, m.date AS meeting_date, m.all_leads, m.kind, tm.name AS team_name, mb.name AS author, u.body FROM meeting_updates u JOIN meetings m ON m.id = u.meeting_id LEFT JOIN teams tm ON tm.id = m.team_id JOIN members mb ON mb.id = u.member_id WHERE (u.body LIKE ?2 OR u.body LIKE ?3) AND ${visible(v, MEETING_VISIBLE)} ORDER BY m.date DESC, u.updated_at DESC LIMIT 20`, v.id, like, hrefLike).catch(() => []),
		all<{ slug: string; title: string; area: string; body: string }>(db, "SELECT p.slug, p.title, p.area, (SELECT v.body FROM kb_versions v WHERE v.page_id = p.id ORDER BY v.id DESC LIMIT 1) AS body FROM kb_pages p WHERE p.removed_at = '' AND (p.audience = 'members' OR ?1) AND EXISTS (SELECT 1 FROM kb_versions v WHERE v.page_id = p.id AND v.id = (SELECT MAX(v2.id) FROM kb_versions v2 WHERE v2.page_id = p.id) AND (v.body LIKE ?2 OR v.body LIKE ?3)) ORDER BY p.title LIMIT 15", exec ? 1 : 0, like, hrefLike).catch(() => [])
	]);
	const labelMt = (title: string, all_leads: number, kind: string, team_name: string | null) =>
		qualifiedMeetingTitle(title, all_leads ? 'All Leads' : kind === 'event' ? 'Club event' : (team_name ?? ''), !!all_leads);
	const out: Backlink[] = [], seen = new Set<string>();
	const matchesTarget = (s: string) => s.includes(token) || s.includes(hrefToken);
	const extract = (text: string) => {
		if (isRichHtml(text)) {
			for (const b of text.split(/<\/(?:p|li|h[1-6]|blockquote|div)>/i)) if (matchesTarget(b)) { const c = docToPlainText(`${b}</p>`).split('\n')[0]?.trim() ?? ''; if (c) return c; }
			return '';
		}
		return text.split(/\r?\n/).map((l) => l.trim()).find((l) => matchesTarget(l)) ?? '';
	};
	for (const m of meetings) {
		if (excludeMeetingId && m.id === excludeMeetingId) continue;
		const snippet = extract(`${m.agenda}\n${m.notes}`), key = `m:${m.id}:${snippet}`;
		if (!seen.has(key)) (seen.add(key), out.push({ kind: 'meeting', title: labelMt(m.title, m.all_leads, m.kind, m.team_name), subtitle: formatDate(m.date), href: `/meetings/${m.id}#agenda`, snippet }));
	}
	for (const u of updates) {
		if (excludeMeetingId && u.meeting_id === excludeMeetingId) continue;
		const snippet = extract(u.body), key = `u:${u.meeting_id}:${u.author}:${snippet}`;
		if (!seen.has(key)) (seen.add(key), out.push({ kind: 'meeting', title: `${labelMt(u.meeting_title, u.all_leads, u.kind, u.team_name)} (${u.author}'s update)`, subtitle: formatDate(u.meeting_date), href: `/meetings/${u.meeting_id}#updates`, snippet }));
	}
	for (const k of kbPages) if (targetPath !== `/handbook/${k.slug}`) out.push({ kind: 'kb', title: k.title, subtitle: `Knowledge base${k.area ? ` · ${k.area}` : ''}`, href: `/handbook/${k.slug}`, snippet: extract(k.body ?? '') });
	return out.slice(0, 25);
}
