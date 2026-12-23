import { error, fail, redirect } from '@sveltejs/kit';
import { first, nowIso, run } from '$lib/server/db';
import { id, readForm, str } from '$lib/server/form';
import { addComment, deleteComment, listComments } from '$lib/server/integrations';
import { backlinksFor, canEdit, canRead, commitLog, commitRevision, latestVersion, pageBySlug, repeatedSource, slugify, valuesFromSections, versionById, type KbPage } from '$lib/server/knowledge';
import { buildStructureDocument, latestStructureCommit, loadKbConfig, saveLayout } from '$lib/server/kb-structure';
import { hasDocTabs, isRichHtml, parseDocTabs, sanitizeDocHtml, serializeDocTabs } from '$lib/doc-html';
import { hasLive } from '$lib/site';
import { publicFields, savePublicFields, saveTeamWebsiteEntry, socialCalendar, teamWebsiteEntry } from '$lib/server/knowledge-public';
import { listOwnerSlides } from '$lib/server/slides';
import { headBookings, loadClubNeedsForm, teamStructure } from '$lib/server/teams';
import { siteFeed } from '$lib/server/website';
import { todayIn } from '$lib/dates';
import { canRunBusiness, isExec } from '$lib/perm';
import type { Viewer } from '$lib/types';
import type { Actions, PageServerLoad } from './$types';

async function find(db: D1Database, v: Viewer, slug: string) {
	const page = await pageBySlug(db, slug);
	if (!page || !canRead(v, page)) error(404, 'Not found');
	if (page.team_id && !(await first(db, "SELECT 1 FROM teams WHERE id = ? AND archived = 0 AND (kind != 'exec' OR ?)", page.team_id, isExec(v) ? 1 : 0))) error(404, 'Not found');
	return page;
}

export const load: PageServerLoad = async ({ params, url, locals: { env, viewer: v } }) => {
	const db = env.DB;
	const exec = isExec(v);
	const business = canRunBusiness(v);
	const page = await find(db, v, params.slug);
	const askedFor = id(url.searchParams.get('v'));
	const wantLayout = exec && url.searchParams.has('layout');
	const hasSocial = page.has_social_calendar !== undefined ? !!page.has_social_calendar : page.slug === 'business';
	const editable = await canEdit(db, v, page);

	const [latest, askedVersion, team, ownerTeam, slides, config, feed, commits, comments, backlinks, structure, structureHead, liveTeamStructure] = await Promise.all([
		latestVersion(db, page.id),
		askedFor ? versionById(db, page.id, askedFor) : Promise.resolve(null),
		page.team_id
			? first<{ id: number; name: string; kind: string; is_business?: number; discord_url: string; github_url: string; cal_url: string }>(
					db,
					'SELECT id, name, kind, is_business, discord_url, github_url, cal_url FROM teams WHERE id = ?',
					page.team_id
				)
			: Promise.resolve(null),
		page.owner_team_id
			? first<{ id: number; name: string; kind: string }>(
					db,
					'SELECT id, name, kind FROM teams WHERE id = ? AND archived = 0',
					page.owner_team_id
				)
			: Promise.resolve(null),
		page.doc_kind === 'slides' ? listOwnerSlides(db, { kind: 'page', id: page.id }) : Promise.resolve([]),
		loadKbConfig(db),
		siteFeed(db),
		commitLog(db, env.APP_SECRET, page.id),
		askedFor ? Promise.resolve([]) : listComments(db, 'kb', page.id).catch(() => []),
		backlinksFor(db, v, `/handbook/${page.slug}`),
		wantLayout ? buildStructureDocument(db) : Promise.resolve(null),
		wantLayout ? latestStructureCommit(db) : Promise.resolve(null),
		page.team_id ? teamStructure(db, page.team_id) : Promise.resolve(null)
	]);
	const shown = askedFor && askedFor !== latest?.id ? askedVersion : latest;
	if (askedFor && !shown) error(404, 'Not found');
	const old = !!shown && shown.id !== latest?.id;
	const showClubNeeds = !old && !!team && (team.kind === 'exec' || !!team.is_business);
	const [fields, teamWebsite, social, clubNeedsRow, clubNeedsForm] = await Promise.all([
		old ? Promise.resolve([]) : publicFields(db, page.id, business, feed),
		!old && team && team.kind === 'project' ? teamWebsiteEntry(db, team, business || editable, business) : Promise.resolve(null),
		!old && hasSocial && business ? socialCalendar(db, todayIn(env.TIMEZONE)) : Promise.resolve(null),
		showClubNeeds && business ? first<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM club_needs_responses').catch(() => null) : Promise.resolve(null),
		showClubNeeds ? loadClubNeedsForm(db) : Promise.resolve(null)
	]);
	const teamHasBoardBookings = !old && !!team && editable
		? headBookings({ id: team.id, name: team.name }, { teams: feed.sections.teams, board: feed.sections.board }).length > 0
		: false;
	const maskedTeamStructure = !old && liveTeamStructure
		? { ...liveTeamStructure, members: exec || editable ? liveTeamStructure.members : liveTeamStructure.members.map((m) => ({ ...m, email: '' })) }
		: null;
	return {
		fields,
		teamWebsite,
		teamStructure: maskedTeamStructure,
		canSeeWebsiteHistory: business,
		social,
		clubNeedsSurvey: showClubNeeds ? { title: clubNeedsForm?.title ?? 'Club Needs Survey', responseCount: business ? (clubNeedsRow?.n ?? 0) : null } : null,
		title: page.title,
		active: 'handbook' as const,
		zone: env.TIMEZONE,
		terminology: config.terminology,
		structure: old ? null : structure,
		structureBase: structureHead?.id ?? 0,
		page,
		docKind: page.doc_kind ?? 'doc',
		slides,
		team,
		ownerTeam,
		teamHasBoardBookings,
		shown,
		old,
		latestId: latest?.id ?? null,
		editable,
		latestBody: editable && !old ? (latest?.body ?? '') : '',
		live: fields.length || editable || hasLive(shown?.body) ? valuesFromSections(feed.sections) : {},
		commits,
		comments: old ? [] : comments,
		backlinks
	};
};

const back = (page: KbPage, q = '') => `/handbook/${page.slug}${q}`;

const cleanBody = (raw: string) => {
	const text = raw.replace(/\r\n/g, '\n').trim();
	if (!text) return '';
	if (hasDocTabs(text)) return serializeDocTabs(parseDocTabs(text).map((t) => ({ ...t, body: isRichHtml(t.body) ? sanitizeDocHtml(t.body) : t.body })), true);
	return isRichHtml(text) ? sanitizeDocHtml(text) : text;
};

export const actions: Actions = {
	publicFields: ({ params, request, locals: { env, viewer } }) => savePublicFields(request, env, viewer, params.slug),
	teamWebsite: async ({ params, request, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		if (!page.team_id) error(404, 'Not found');
		const team = await first<{ id: number; name: string; kind: string }>(env.DB, 'SELECT id, name, kind FROM teams WHERE id = ? AND archived = 0', page.team_id);
		if (!team) error(404, 'Not found');
		return saveTeamWebsiteEntry(request, env, v, page, team);
	},
	layout: async ({ params, request, url, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		return saveLayout(await readForm(request), env, v, url, (doc) => {
			const sections = (doc as { sections?: { pages?: { id?: number; slug?: string; title?: string }[] }[] } | null)?.sections ?? [];
			const mine = sections.flatMap((s) => s.pages ?? []).find((p) => p.id === page.id);
			return `/handbook/${mine ? slugify(mine.slug?.trim() || String(mine.title ?? page.title)) : page.slug}`;
		});
	},
	autosave: async ({ params, request, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		if (!(await canEdit(env.DB, v, page))) return fail(403, { ok: false, error: 'forbidden' });
		const form = await readForm(request);
		const body = cleanBody(str(form.body, 100000));
		const note = str(form.note, 200).trim();
		const base = id(form.base) ?? 0;
		const latest = await latestVersion(env.DB, page.id);
		const latestId = latest?.id ?? 0;
		if (base !== latestId) return fail(409, { ok: false, error: 'stale', latestId });
		if ((latest?.body ?? '') === body) return { ok: true, unchanged: true, latestId };
		const skipDuplicateCheck = page.owner_team_id != null || page.doc_kind === 'slides';
		const duplicate = skipDuplicateCheck ? null : await repeatedSource(env.DB, page.slug, null, latest?.body, body, isExec(v), { ignoreTeamId: page.team_id });
		if (duplicate) return fail(400, { ok: false, error: 'duplicate', duplicate, latestId });
		const saved = await commitRevision(env.DB, env.APP_SECRET, { pageId: page.id, body, editedBy: v.id, note: note || 'Autosaved', expectedLatestId: latestId });
		if (!saved.ok) return fail(saved.reason === 'stale' ? 409 : 400, { ok: false, error: saved.reason, latestId });
		return { ok: true, latestId: saved.id, savedAt: nowIso() };
	},
	save: async ({ params, request, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		if (!(await canEdit(env.DB, v, page))) redirect(303, back(page, '?error=forbidden'));
		const form = await readForm(request);
		const body = cleanBody(str(form.body, 100000));
		const latest = await latestVersion(env.DB, page.id);
		if ((latest?.id ?? 0) !== (id(form.base) ?? 0)) redirect(303, back(page, '?edit&error=stale'));
		if ((latest?.body ?? '') === body) redirect(303, back(page, '?ok=site-unchanged'));
		const skipDuplicateCheck = page.owner_team_id != null || page.doc_kind === 'slides';
		const duplicate = skipDuplicateCheck ? null : await repeatedSource(env.DB, page.slug, null, latest?.body, body, isExec(v), { ignoreTeamId: page.team_id });
		if (duplicate) return fail(400, { duplicate, draft: body, note: str(form.note, 200) });
		const saved = await commitRevision(env.DB, env.APP_SECRET, { pageId: page.id, body, editedBy: v.id, note: str(form.note, 200), expectedLatestId: latest?.id ?? 0 });
		if (!saved.ok) redirect(303, back(page, `?edit&error=${saved.reason}`));
		redirect(303, back(page, '?ok=saved'));
	},
	settings: async ({ params, request, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		if (!isExec(v)) redirect(303, back(page, '?error=forbidden'));
		const form = await readForm(request);
		const title = str(form.title, 120).trim();
		if (!title) redirect(303, back(page, '?error=missing'));
		const audience = form.audience === 'execs' ? 'execs' : 'members';
		if (audience === 'execs' && (await first(env.DB, 'SELECT 1 FROM kb_website_fields WHERE page_id=?', page.id))) error(400, 'This topic contains public website fields.');
		const area = str(form.area, 60).trim() || (page.team_id ? 'Teams' : '');
		if (page.team_id && (await first(env.DB, 'SELECT 1 FROM teams WHERE lower(name) = lower(?) AND id != ?', title, page.team_id))) redirect(303, back(page, '?error=exists'));
		await run(env.DB, 'UPDATE kb_pages SET title = ?, area = ?, audience = ? WHERE id = ?', title, area, audience, page.id);
		if (page.team_id) {
			const nextKind = audience === 'execs' ? 'exec' : 'project';
			await run(env.DB, 'UPDATE teams SET name = ?, kind = ? WHERE id = ? AND (name != ? OR kind != ?)', title, nextKind, page.team_id, title, nextKind);
		}
		redirect(303, back(page, '?ok=saved'));
	},
	remove: async ({ params, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		if (!isExec(v)) redirect(303, back(page, '?error=forbidden'));
		if (await first(env.DB, 'SELECT 1 FROM kb_website_fields WHERE page_id=?', page.id)) error(400, 'This topic contains public website fields.');
		if (page.team_id) error(400, 'Every team has a document.');
		await run(env.DB, 'UPDATE kb_pages SET removed_at = ? WHERE id = ?', nowIso(), page.id);
		redirect(303, '/handbook?ok=page-removed');
	},
	comment: async ({ params, request, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		const body = str((await readForm(request)).body, 5000);
		if (!body) redirect(303, back(page, '?error=missing'));
		await addComment(env.DB, v, 'kb', page.id, body);
		redirect(303, back(page, '?ok=commented'));
	},
	deleteComment: async ({ params, request, locals: { env, viewer: v } }) => {
		const page = await find(env.DB, v, params.slug);
		const cid = id((await readForm(request)).comment_id) ?? 0;
		if (cid) await deleteComment(env.DB, v, cid).catch(() => {});
		redirect(303, back(page, '?ok=deleted'));
	}
};
