import { error, fail, redirect } from '@sveltejs/kit';
import { canRunBusiness, isExec } from '../perm.ts';
import type { Env, Viewer } from '../types.ts';
import { activeMembers, all, first, run } from './db.ts';
import { businessOnly, id, isHttpUrl, readForm, str, type FormData } from './form.ts';
import { applySectionOverrides, loadKbConfig } from './kb-structure.ts';
import { canEdit, repeatedSource, slugify, type KbPage } from './knowledge.ts';
import { coerce, edit, hubTeams, saveSection, sectionData, SECTIONS, withHubTeams, type Field, type HubTeam, type Section } from './site.ts';
import { boardPeople, siteFeed } from './website.ts';

type Data = Record<string, unknown>;
const plain = (s: unknown) => String(s ?? '').trim().toLowerCase();

export function singleTeamFields(teamsSection: Section): Field[] {
	const list = teamsSection.fields.find((f) => f.t === 'list' && f.k === 'items');
	if (!list || list.t !== 'list') return [];
	const byKey = new Map(list.fields.map((f) => [f.k, f])), order = ['line', 'goals', 'code'];
	return [...order.map((k) => byKey.get(k)).filter((f): f is Field => !!f), ...list.fields.filter((f) => f.k !== 'team' && f.k !== 'k' && !order.includes(f.k))];
}

export const sharedTeamsFields = (teamsSection: Section) => teamsSection.fields.filter((f) => f.k !== 'items');

export function findTeamItemIndex(items: Data[], teamId: number, teamName?: string): number {
	const byId = items.findIndex((i) => Number(i.team) === teamId);
	if (byId >= 0 || !teamName) return byId;
	const target = plain(teamName);
	return items.findIndex((i) => [i.short, i.name, plain(i.name).replace(/ (team|agent)$/, '')].some((n) => plain(n) === target));
}

export const topicForSection = (db: D1Database, key: string) =>
	first<{ slug: string }>(db, 'SELECT p.slug FROM kb_website_fields f JOIN kb_pages p ON p.id=f.page_id WHERE f.section=?', key);

export type TeamDirectoryLink = { teamId: number; name: string; short: string; k: string; line: string; heads: string[]; slug: string | null };

export async function publicFields(db: D1Database, pageId: number, editable: boolean, preloadedFeed?: Awaited<ReturnType<typeof siteFeed>>) {
	const keys = await all<{ section: string; sort: number }>(db, 'SELECT section, sort FROM kb_website_fields WHERE page_id=? ORDER BY sort, section', pageId)
		.catch(() => all<{ section: string }>(db, 'SELECT section FROM kb_website_fields WHERE page_id=?', pageId).then((r) => r.map((x, i) => ({ ...x, sort: i }))));
	if (!keys.length) return [];
	const hasTeams = keys.some((k) => k.section === 'teams');
	const [{ sections }, teams, board, config, teamPages] = await Promise.all([
		preloadedFeed ? Promise.resolve(preloadedFeed) : siteFeed(db), editable || hasTeams ? hubTeams(db) : [], editable ? boardPeople(db) : [], loadKbConfig(db),
		hasTeams ? all<{ team_id: number; slug: string }>(db, "SELECT team_id, slug FROM kb_pages WHERE team_id IS NOT NULL AND removed_at = ''") : Promise.resolve([])
	]);
	const slugByTeam = new Map(teamPages.map((p) => [p.team_id, p.slug])), order = new Map(keys.map((k, i) => [k.section, i]));
	const matched = SECTIONS.filter((s) => order.has(s.key)).sort((a, b) => (order.get(a.key) ?? 0) - (order.get(b.key) ?? 0)).map((s) => applySectionOverrides(s, config));
	return Promise.all(matched.map(async (section) => {
		const { data, row } = await sectionData(db, section.key);
		if (editable && section.key === 'board') data.members = (data.members as Data[]).map((m) => ({ ...m, member: m.member ?? board.find((b) => b.name === m.name)?.id }));
		const display = ['teams', 'board', 'stats'].includes(section.key) ? sections[section.key] : data;
		const teamLinks: TeamDirectoryLink[] = section.key === 'teams'
			? ((display.items as Data[]) ?? []).map((item) => ({ teamId: Number(item.team), name: String(item.name ?? ''), short: String(item.short ?? item.name ?? ''), k: String(item.k ?? ''), line: String(item.line ?? ''), heads: Array.isArray(item.heads) ? item.heads.map(String) : [], slug: slugByTeam.get(Number(item.team)) ?? null }))
			: [];
		return { section, display, teamLinks, editor: editable ? { data: section.key === 'stats' ? sections.stats : section.key === 'teams' ? withHubTeams(data, teams) : data, base: row?.id ?? 0, teams, board } : null };
	}));
}

async function saveSectionForm(request: Request, env: Env, viewer: Viewer, sectionKey: string, backPath: string, slugForDup: string | null) {
	businessOnly(viewer);
	const form = await readForm(request), baseSection = SECTIONS.find((s) => s.key === sectionKey);
	if (!baseSection) error(404, 'Not found');
	const section = applySectionOverrides(baseSection, await loadKbConfig(env.DB));
	const [raw, note, base] = [str(form.data, 400_000), str(form.note, 200), id(form.base)];
	let input: unknown = null;
	try { input = JSON.parse(raw); } catch {}
	const { row, data: current } = await sectionData(env.DB, section.key);
	if (!input) return fail(400, { sectionKey: section.key, title: section.title, data: current, errors: ['JavaScript is required to save.'], note: '', stale: undefined, staleShown: false });
	const errors: string[] = [];
	const data = section.key === 'teams'
		? { ...coerce(section.fields.filter((f) => f.k !== 'items'), input, errors), items: Array.isArray(current.items) ? current.items : [] }
		: coerce(section.fields, input, errors);
	if (section.key === 'stats' && Array.isArray(data.items)) {
		const used = new Set<string>();
		data.items = (data.items as Data[]).map((item, idx) => {
			const label = String(item.label ?? '').trim();
			const k = String(item.key ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || slugify(label) || `stat-${idx + 1}`;
			let cand = k;
			for (let n = 2; used.has(cand); n++) cand = `${k}-${n}`;
			used.add(cand);
			return { ...item, key: cand, prose: String(item.prose ?? '').trim() || label };
		});
	}
	if (section.key === 'board') {
		const valid = new Set((await boardPeople(env.DB)).map((p) => p.id)), chosen = (data.members as { member: number }[]).map((p) => p.member);
		if (chosen.some((mid) => !valid.has(mid)) || new Set(chosen).size !== chosen.length) errors.push('Choose each active board member only once.');
	}
	if (slugForDup) {
		const dup = await repeatedSource(env.DB, slugForDup, section.key, current, data, isExec(viewer));
		if (dup) errors.push(`“${dup.fact}” already appears in ${dup.title}. Use its source at ${dup.href}.`);
	}
	if (errors.length) return fail(400, { sectionKey: section.key, title: section.title, data, errors, note, stale: undefined, staleShown: false });
	if ((row?.id ?? null) !== base && str(form.force) !== '1') return fail(400, { sectionKey: section.key, title: section.title, data, errors: [], note, stale: edit(row), staleShown: true });
	const saved = await saveSection(env.DB, section.key, data, viewer.id, note, null, str(form.force) === '1' ? undefined : base);
	redirect(303, `${backPath}?ok=${saved ? 'site-saved' : 'site-unchanged'}#${section.key}`);
}

export async function savePublicFields(request: Request, env: Env, viewer: Viewer, slug: string, oldKey?: string) {
	const key = oldKey ?? str((await readForm(request.clone() as Request)).section);
	if ((await topicForSection(env.DB, key))?.slug !== slug) error(404, 'Not found');
	return saveSectionForm(request, env, viewer, key, `/handbook/${slug}`, slug);
}

export async function standalonePublicField(db: D1Database, sectionKey: 'events' | 'board', editable: boolean, preloadedFeed?: Awaited<ReturnType<typeof siteFeed>>) {
	const base = SECTIONS.find((s) => s.key === sectionKey);
	if (!base) return null;
	const [{ sections }, teams, board, config, { data, row }] = await Promise.all([preloadedFeed ? Promise.resolve(preloadedFeed) : siteFeed(db), editable ? hubTeams(db) : [], editable ? boardPeople(db) : [], loadKbConfig(db), sectionData(db, sectionKey)]);
	const section = applySectionOverrides(base, config);
	if (editable && section.key === 'board') data.members = (data.members as Data[]).map((m) => ({ ...m, member: m.member ?? board.find((b) => b.name === m.name)?.id }));
	return { section, display: section.key === 'board' ? sections.board : data, teamLinks: [] as TeamDirectoryLink[], editor: editable ? { data, base: row?.id ?? 0, teams, board } : null };
}

export const saveStandalonePublicField = (request: Request, env: Env, viewer: Viewer, sectionKey: 'events' | 'board', backPath: string) =>
	saveSectionForm(request, env, viewer, sectionKey, backPath, null);

export type TeamWebsiteDisplay = { k: string; name: string; short: string; line: string; goals: string[]; code: string[]; heads: string[]; leads: { name: string; title: string }[] };
export type TeamWebsiteShared = { label: string; heading: string; lede: string; goalsLabel: string; codeLabel: string };
export type TeamWebsiteEntry = {
	exists: boolean; teamId: number; teamName: string; hub: HubTeam | null; goalsLabel: string; codeLabel: string; repoHref: string;
	fields: Field[]; sharedFields: Field[]; display: TeamWebsiteDisplay | null;
	editor: { data: { k: string; line: string; goals: string[]; code: string[]; shared?: TeamWebsiteShared }; base: number; canRemove: boolean; canEditShared: boolean } | null;
};

const readShared = (d: Data): TeamWebsiteShared => ({ label: String(d.label ?? ''), heading: String(d.heading ?? ''), lede: String(d.lede ?? ''), goalsLabel: String(d.goalsLabel ?? ''), codeLabel: String(d.codeLabel ?? '') });

export async function teamWebsiteEntry(db: D1Database, team: { id: number; name: string }, editable: boolean, canManageSite: boolean): Promise<TeamWebsiteEntry> {
	const [{ data, row }, { data: project }, teams, config] = await Promise.all([sectionData(db, 'teams'), sectionData(db, 'project'), hubTeams(db), loadKbConfig(db)]);
	const eff = applySectionOverrides(SECTIONS.find((s) => s.key === 'teams')!, config);
	const matched = ((withHubTeams(data, teams).items as Data[]) ?? []).find((i) => Number(i.team) === team.id), hub = teams.find((t) => t.id === team.id) ?? null;
	const display: TeamWebsiteDisplay | null = matched ? {
		k: String(matched.k ?? ''), name: String(matched.name ?? hub?.name ?? team.name), short: String(matched.short ?? hub?.name ?? team.name), line: String(matched.line ?? ''),
		goals: Array.isArray(matched.goals) ? matched.goals.map(String).filter(Boolean) : [], code: Array.isArray(matched.code) ? matched.code.map(String).filter(Boolean) : [],
		heads: Array.isArray(matched.heads) ? matched.heads.map(String) : [], leads: Array.isArray(matched.leads) ? (matched.leads as { name: string; title: string }[]) : []
	} : null;
	return {
		exists: !!display, teamId: team.id, teamName: team.name, hub, goalsLabel: String(data.goalsLabel ?? '').trim() || 'Goals this semester',
		codeLabel: String(data.codeLabel ?? '').trim() || 'Code', repoHref: String(project.repoHref ?? '').trim().replace(/\/$/, ''),
		fields: singleTeamFields(eff), sharedFields: sharedTeamsFields(eff), display,
		editor: editable ? { data: { k: display?.k || slugify(team.name), line: display?.line ?? '', goals: display?.goals ?? [], code: display?.code ?? [], ...(canManageSite ? { shared: readShared(data) } : {}) }, base: row?.id ?? 0, canRemove: canManageSite && !!display, canEditShared: canManageSite } : null
	};
}

export async function saveTeamWebsiteEntry(request: Request, env: Env, viewer: Viewer, page: KbPage, team: { id: number; name: string; kind: string }) {
	if (team.kind !== 'project') error(400, 'Only project teams appear on the public Teams page.');
	const canManageSite = canRunBusiness(viewer);
	if (!canManageSite && !(await canEdit(env.DB, viewer, page))) error(403, 'Not allowed');
	const form = await readForm(request), [note, base, remove, force] = [str(form.note, 200), id(form.base), str(form.remove) === '1', str(form.force) === '1'];
	const [{ row, data: current }, config] = await Promise.all([sectionData(env.DB, 'teams'), loadKbConfig(env.DB)]);
	const currentItems = Array.isArray(current.items) ? (current.items as Data[]) : [], idx = findTeamItemIndex(currentItems, team.id, team.name), currentShared = readShared(current);
	const fallbackData = { k: idx >= 0 ? String(currentItems[idx].k ?? '') : slugify(team.name), line: idx >= 0 ? String(currentItems[idx].line ?? '') : '', goals: idx >= 0 && Array.isArray(currentItems[idx].goals) ? currentItems[idx].goals.map(String) : [], code: idx >= 0 && Array.isArray(currentItems[idx].code) ? currentItems[idx].code.map(String) : [], ...(canManageSite ? { shared: currentShared } : {}) };

	if (remove) {
		if (!canManageSite) error(403, 'Not allowed');
		if (idx < 0) redirect(303, `/handbook/${page.slug}?ok=site-unchanged#team-website`);
		if ((row?.id ?? null) !== base && !force) return fail(400, { teamWebsite: { data: fallbackData, errors: [], note, stale: edit(row), staleShown: true } });
		const saved = await saveSection(env.DB, 'teams', { ...current, items: currentItems.filter((_, i) => i !== idx) }, viewer.id, note || `Removed ${team.name} from the website`, null, force ? undefined : base, page.id);
		redirect(303, `/handbook/${page.slug}?ok=${saved ? 'site-saved' : 'site-unchanged'}#team-website`);
	}

	let input: unknown = null;
	try { input = JSON.parse(str(form.data, 100_000)); } catch {}
	if (!input || typeof input !== 'object' || Array.isArray(input)) return fail(400, { teamWebsite: { data: fallbackData, errors: ['JavaScript is required to save.'], note: '', stale: undefined, staleShown: false } });
	const eff = applySectionOverrides(SECTIONS.find((s) => s.key === 'teams')!, config), errors: string[] = [];
	const coerced = coerce(singleTeamFields(eff), input, errors), inObj = input as Data;
	const coercedShared = canManageSite && inObj.shared && typeof inObj.shared === 'object' ? coerce(sharedTeamsFields(eff), inObj.shared, errors, 'Shared Teams page') : null;
	const k = String(coerced.k ?? fallbackData.k ?? slugify(team.name)).trim().toLowerCase();
	if (k && !/^[a-z0-9-]+$/.test(k)) errors.push('Key: use lowercase letters, numbers, and hyphens only.');
	if (k && currentItems.some((it, i) => i !== idx && plain(it.k) === k)) errors.push(`Key: another team already uses “${k}”.`);
	const nextEntry: Data = { k, team: team.id, line: coerced.line, goals: coerced.goals, code: coerced.code };
	const nextData: Data = { ...current, ...(coercedShared ?? {}), items: idx >= 0 ? currentItems.map((it, i) => (i === idx ? nextEntry : it)) : [...currentItems, nextEntry] };
	const dup = await repeatedSource(env.DB, page.slug, 'teams', current, nextData, isExec(viewer), { ignoreTeamId: team.id });
	if (dup) errors.push(`“${dup.fact}” already appears in ${dup.title}. Use its source at ${dup.href}.`);
	const formData = { k, line: String(coerced.line ?? ''), goals: Array.isArray(coerced.goals) ? (coerced.goals as string[]) : [], code: Array.isArray(coerced.code) ? (coerced.code as string[]) : [], ...(canManageSite ? { shared: coercedShared ? readShared(coercedShared) : currentShared } : {}) };
	if (errors.length) return fail(400, { teamWebsite: { data: formData, errors, note, stale: undefined, staleShown: false } });
	if ((row?.id ?? null) !== base && !force) return fail(400, { teamWebsite: { data: formData, errors: [], note, stale: edit(row), staleShown: true } });
	const saved = await saveSection(env.DB, 'teams', nextData, viewer.id, note || `${idx >= 0 ? 'Updated' : 'Added'} ${team.name} on the website`, null, force ? undefined : base, page.id);
	redirect(303, `/handbook/${page.slug}?ok=${saved ? 'site-saved' : 'site-unchanged'}#team-website`);
}

export type SocialPost = { id: number; platform: string; post_date: string; post_time: string; body: string; owner_id: number | null; owner: string | null; status: 'planned' | 'posted'; link: string };
export const listPosts = (db: D1Database) => all<SocialPost>(db, "SELECT p.id, p.platform, p.post_date, p.post_time, p.body, p.owner_id, m.name AS owner, p.status, p.link FROM social_posts p LEFT JOIN members m ON m.id = p.owner_id ORDER BY p.post_date, p.post_time = '', p.post_time, p.id");
export const platforms = async (db: D1Database) => (await all<{ platform: string }>(db, 'SELECT DISTINCT platform FROM social_posts ORDER BY platform COLLATE NOCASE')).map((r) => r.platform);
export function readPost(form: FormData) {
	const values = { platform: str(form.platform, 60), post_date: str(form.post_date, 10), post_time: str(form.post_time, 5), body: str(form.body, 4000), owner_id: id(form.owner_id), link: str(form.link, 2048) };
	if (!values.platform || !values.body) return { values, error: 'missing' };
	if (!/^\d{4}-\d{2}-\d{2}$/.test(values.post_date) || (values.post_time && !/^\d{2}:\d{2}$/.test(values.post_time))) return { values, error: 'date' };
	return { values, error: values.link && !isHttpUrl(values.link) ? 'library-link' : '' };
}
export type PostInput = ReturnType<typeof readPost>['values'];
export const addPost = (db: D1Database, v: PostInput, by: number) => run(db, 'INSERT INTO social_posts (platform, post_date, post_time, body, owner_id, link, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)', v.platform, v.post_date, v.post_time, v.body, v.owner_id, v.link, by);
export const savePost = (db: D1Database, postId: number, v: PostInput) => run(db, "UPDATE social_posts SET platform = ?, post_date = ?, post_time = ?, body = ?, owner_id = ?, link = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?", v.platform, v.post_date, v.post_time, v.body, v.owner_id, v.link, postId);
export async function socialCalendar(db: D1Database, today: string) {
	const [posts, used, members] = await Promise.all([listPosts(db), platforms(db), activeMembers(db)]);
	return { posts, platforms: used, today, members: members.map(({ id, name, email }) => ({ id, name, email })) };
}
