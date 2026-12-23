import { redirect } from '@sveltejs/kit';
import { isActiveDecision, isPastDecision, type DecisionScope } from '$lib/decisions';
import { surveyArchiveKey } from '$lib/ui';
import { visibleFiles } from '$lib/server/files';
import { all, first, run } from '$lib/server/db';
import { listVisibleDecisions } from '$lib/server/decisions';
import { id, readForm, str } from '$lib/server/form';
import { saveLayout } from '$lib/server/kb-structure';
import { buildStructureDocument, latestStructureCommit, loadKbConfig } from '$lib/server/kb-structure';
import { createPage, pageBySlug, pagesFor, type Audience, type DocKind } from '$lib/server/knowledge';
import { createOwnerSlide } from '$lib/server/slides';
import { clubNow } from '$lib/server/meetings';
import { SECTIONS } from '$lib/server/site';
import { sectionData } from '$lib/server/site';
import { isExec } from '$lib/perm';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, locals: { env, viewer: v } }) => {
	const tab: 'docs' | 'decisions' = url.searchParams.get('tab') === 'decisions' ? 'decisions' : 'docs';
	const rawStatus = (url.searchParams.get('status') ?? 'active').trim().toLowerCase();
	const statusTab: 'active' | 'proposed' | 'past' = rawStatus === 'proposed' || rawStatus === 'past' ? rawStatus : 'active';
	const rawScope = (url.searchParams.get('scope') ?? 'all').trim().toLowerCase();
	const scopeFilter: DecisionScope | 'all' =
		rawScope === 'club' || rawScope === 'all_leads' || rawScope === 'exec' || rawScope === 'team' ? rawScope : 'all';
	const teamFilter = id(url.searchParams.get('team'));
	const { date: today } = clubNow(env.TIMEZONE);
	const exec = isExec(v);

	const wantLayout = exec && url.searchParams.has('layout');
	const [readable, files, metadata, config, teamsSite, fieldMappings, allVisibleDecisions, decisionTeams, structure, structureHead, removed] = await Promise.all([
		pagesFor(env.DB, v),
		tab === 'docs' ? visibleFiles(env.DB, v) : Promise.resolve([]),
		tab === 'docs'
			? all<{ id: number; published: number; edited_at: string | null }>(
					env.DB,
					`SELECT p.id,
					EXISTS(SELECT 1 FROM kb_website_fields WHERE page_id=p.id) AS published,
					(SELECT max(edited_at) FROM kb_revisions WHERE page_id=p.id AND social_post_id IS NULL) AS edited_at
					FROM kb_pages p WHERE p.removed_at=''`
				)
			: Promise.resolve([]),
		loadKbConfig(env.DB),
		tab === 'docs' ? sectionData(env.DB, 'teams') : Promise.resolve({ data: {} as Record<string, unknown>, row: null }),
		tab === 'docs'
			? all<{ section: string; slug: string; title: string }>(
					env.DB,
					`SELECT f.section, p.slug, p.title FROM kb_website_fields f JOIN kb_pages p ON p.id = f.page_id WHERE p.removed_at = ''`
				).catch(() => [])
			: Promise.resolve([]),
		listVisibleDecisions(env.DB, v, { status: 'all', limit: 200 }),
		all<{ id: number; name: string; kind: string }>(
			env.DB,
			`SELECT id, name, kind FROM teams WHERE archived = 0 ${exec ? '' : "AND kind = 'project'"} ORDER BY kind = 'exec' DESC, name COLLATE NOCASE`
		),
		wantLayout ? buildStructureDocument(env.DB) : Promise.resolve(null),
		wantLayout ? latestStructureCommit(env.DB) : Promise.resolve(null),
		exec && tab === 'docs' ? all<{ id: number; title: string; removed_at: string }>(env.DB, `SELECT id, title, removed_at FROM kb_pages WHERE removed_at != '' ORDER BY removed_at DESC`) : Promise.resolve([])
	]);
	const decisionCounts = {
		active: allVisibleDecisions.filter((d) => isActiveDecision(d.status)).length,
		proposed: allVisibleDecisions.filter((d) => d.status === 'proposed').length,
		past: allVisibleDecisions.filter((d) => isPastDecision(d.status)).length
	};
	const decisions = allVisibleDecisions.filter((d) => {
		if (statusTab === 'active' ? !isActiveDecision(d.status) : statusTab === 'past' ? !isPastDecision(d.status) : d.status !== 'proposed') return false;
		if (scopeFilter !== 'all' && d.scope !== scopeFilter) return false;
		if (teamFilter && d.team_id !== teamFilter) return false;
		return true;
	});
	const mappingBySection = new Map(fieldMappings.map((m) => [m.section, m]));
	const websiteVars = SECTIONS.filter((s) => mappingBySection.has(s.key)).map((s) => {
		const m = mappingBySection.get(s.key)!;
		return {
			key: s.key,
			title: s.title,
			where: s.where,
			fields: s.fields.map((f) => f.label).slice(0, 6).join(' · '),
			pageTitle: m.title,
			href: `/handbook/${m.slug}#${s.key}`,
			editHref: `/handbook/${m.slug}?edit#${s.key}`
		};
	});
	const publishedTeamIds = new Set(
		(Array.isArray(teamsSite.data.items) ? (teamsSite.data.items as Record<string, unknown>[]) : [])
			.map((i) => Number(i?.team))
			.filter((n) => Number.isInteger(n) && n > 0)
	);
	const meta = new Map(metadata.map((m) => [m.id, m]));
	const pages = readable.map((p) => ({
		...p,
		published: meta.get(p.id)?.published || (p.team_id !== null && publishedTeamIds.has(p.team_id) ? 1 : 0),
		edited_at: meta.get(p.id)?.edited_at
	}));
	const areasMap = new Map<string, { name: string; description: string; pages: typeof pages }>();
	for (const name of config.sectionOrder) {
		areasMap.set(name, { name, description: config.sectionDescriptions.get(name) ?? '', pages: [] });
	}
	for (const p of pages) {
		const name = p.area || (p.team_id !== null ? 'Teams' : 'Other');
		let area = areasMap.get(name);
		if (!area) {
			area = { name, description: config.sectionDescriptions.get(name) ?? '', pages: [] };
			areasMap.set(name, area);
		}
		area.pages.push(p);
	}
	const areas = [...areasMap.values()].filter((a) => a.pages.length > 0);
	return {
		title: tab === 'decisions' ? `Decisions · ${config.terminology.hubLabel}` : config.terminology.hubLabel,
		active: 'handbook' as const,
		tab,
		today,
		statusTab,
		scopeFilter,
		teamFilter,
		decisionCounts,
		decisions,
		decisionTeams,
		isExec: exec,
		zone: env.TIMEZONE,
		terminology: config.terminology,
		areas,
		websiteVars,
		structure,
		structureBase: structureHead?.id ?? 0,
		archive: files
			.map(({ place, files }) => ({
				place: place.name,
				files: files.filter((f) => f.key !== surveyArchiveKey).map(({ key, name }) => ({ key, name }))
			}))
			.filter((group) => group.files.length),
		removed
	};
};

export const actions: Actions = {
	layout: async ({ request, url, locals: { env, viewer: v } }) => saveLayout(await readForm(request), env, v, url, () => '/handbook'),
	create: async ({ request, locals: { env, viewer: v } }) => {
		const form = await readForm(request);
		const title = str(form.title, 120).trim();
		if (!title) redirect(303, '/handbook?error=missing');
		const docKind: DocKind = form.doc_kind === 'slides' ? 'slides' : 'doc';
		let audience: Audience = isExec(v) && form.audience === 'execs' ? 'execs' : 'members';
		let ownerTeamId: number | null = id(form.owner_team_id) ?? null;
		let area = str(form.area, 60).trim();
		if (ownerTeamId) {
			const team = await first<{ id: number; name: string; kind: string }>(
				env.DB,
				'SELECT id, name, kind FROM teams WHERE id = ? AND archived = 0',
				ownerTeamId
			);
			if (!team || (team.kind === 'exec' && !isExec(v))) {
				ownerTeamId = null;
			} else {
				if (team.kind === 'exec') audience = 'execs';
				if (!area) area = team.name;
			}
		}
		const slug = await createPage(env.DB, v, {
			title,
			area: area || 'Project & teams',
			audience,
			owner_team_id: ownerTeamId,
			doc_kind: docKind
		});
		if (docKind === 'slides') {
			const created = await pageBySlug(env.DB, slug);
			if (created) {
				await createOwnerSlide(env.DB, { kind: 'page', id: created.id }, v.id, {
					kind: 'title',
					title,
					subtitle: ''
				}).catch(() => {});
			}
			redirect(303, `/handbook/${slug}`);
		}
		redirect(303, `/handbook/${slug}?edit`);
	},
	restore: async ({ request, locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/handbook?error=forbidden');
		const page = id((await readForm(request)).id);
		if (page) await run(env.DB, `UPDATE kb_pages SET removed_at = '' WHERE id = ?`, page);
		redirect(303, '/handbook?ok=page-restored');
	}
};
