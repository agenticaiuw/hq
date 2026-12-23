<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { opensDialog } from '$lib/actions.js';
	import KbLayoutEditor from '$lib/components/KbLayoutEditor.svelte';
	import NewDocumentDialog from '$lib/components/NewDocumentDialog.svelte';
	import PageHead from '$lib/components/PageHead.svelte';
	import { formatDate, formatTimestamp } from '$lib/dates';
	import { formatVoteSummary, isPastDecision, isReviewDue, scopeLabel, statusLabel, type DecisionScope } from '$lib/decisions';
	import { isExec } from '$lib/perm';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form?: ActionData } = $props();
	const exec = $derived(isExec(data.viewer));
	const t = $derived(data.terminology);
	const editingLayout = $derived(data.tab === 'docs' && exec && !!data.structure && (page.url.searchParams.has('layout') || !!form?.layoutErrors));

	function decHref(status: string, scope = data.scopeFilter, team = data.teamFilter) {
		const p = new URLSearchParams({ tab: 'decisions' });
		if (status !== 'active') p.set('status', status);
		if (scope !== 'all') p.set('scope', scope);
		if (team) p.set('team', String(team));
		return `/handbook?${p.toString()}`;
	}

	const currentScopeVal = $derived(data.teamFilter ? `team:${data.teamFilter}` : data.scopeFilter);

	function onScopeChange(val: string) {
		if (val.startsWith('team:')) goto(decHref(data.statusTab, 'team', Number(val.slice(5))));
		else goto(decHref(data.statusTab, val as DecisionScope | 'all', 0));
	}
</script>

<PageHead title={t.hubLabel} sub={editingLayout ? `Click any title to rename; use the arrows or dropdowns to reorder.` : undefined}>
	{#snippet actions()}
		{#if data.tab === 'docs'}
			{#if exec}
				{#if editingLayout}
					<a class="btn ghost" href="/handbook">Cancel</a>
				{:else}
					<a class="btn" href="/handbook?layout">Organize</a>
				{/if}
			{/if}
			{#if !editingLayout}<button type="button" class="btn primary" aria-haspopup="dialog" aria-controls="new-kb-doc" use:opensDialog={'new-kb-doc'}>New document</button>{/if}
			<a class="btn" href="/handbook/handbook.pdf" target="_blank" rel="noopener" data-sveltekit-reload>Handbook PDF</a>
			<a class="btn" href="/handbook/constitution" data-sveltekit-reload>Constitution</a>
		{/if}
	{/snippet}
</PageHead>

<nav class="kb-tabs" aria-label="Knowledge base sections">
	<a class="kb-tab" href="/handbook" aria-current={data.tab === 'docs' ? 'page' : undefined}>Documents</a>
	<a class="kb-tab" href="/handbook?tab=decisions" aria-current={data.tab === 'decisions' ? 'page' : undefined}>
		Decisions{#if data.decisionCounts.active}<span class="count">{data.decisionCounts.active}</span>{/if}
	</a>
</nav>

{#if data.tab === 'decisions'}
	<div class="dec-bar">
		<nav class="seg" aria-label="Decision status">
			<a href={decHref('active')} aria-current={data.statusTab === 'active' ? 'page' : undefined}>Active{#if data.decisionCounts.active}{' '}({data.decisionCounts.active}){/if}</a>
			<a href={decHref('proposed')} aria-current={data.statusTab === 'proposed' ? 'page' : undefined}>Proposed{#if data.decisionCounts.proposed}{' '}({data.decisionCounts.proposed}){/if}</a>
			<a href={decHref('past')} aria-current={data.statusTab === 'past' ? 'page' : undefined}>Past{#if data.decisionCounts.past}{' '}({data.decisionCounts.past}){/if}</a>
		</nav>
		<select class="dec-scope-sel" aria-label="Filter by scope" value={currentScopeVal} onchange={(e) => onScopeChange(e.currentTarget.value)}>
			<option value="all">All scopes</option>
			<option value="club">Club-wide</option>
			<option value="all_leads">All Leads</option>
			{#if data.isExec}<option value="exec">Exec Board</option>{/if}
			{#each data.decisionTeams.filter((tm) => tm.kind === 'project') as tm (tm.id)}
				<option value="team:{tm.id}">{tm.name}</option>
			{/each}
		</select>
	</div>

	{#if data.decisions.length === 0}
		<p class="empty">{data.statusTab === 'active' ? 'No active decisions.' : data.statusTab === 'proposed' ? 'No open proposals.' : 'No past decisions.'}</p>
	{:else}
		<ul class="dec-list">
			{#each data.decisions as d (d.id)}
				{@const total = (d.agree_count ?? 0) + (d.tweak_count ?? 0) + (d.disagree_count ?? 0)}
				<li>
					<a class="card dec-item" class:past={isPastDecision(d.status)} href="/decisions/{d.id}">
						<div class="dec-top">
							<span class="dec-title">{d.title}</span>
							<div class="dec-badges">
								{#if d.status !== 'proposed'}<span class="pill" class:done={d.status === 'active'} class:overdue={d.status === 'rejected'}>{statusLabel(d.status)}</span>{/if}
								{#if isReviewDue(d, data.today)}<span class="pill today">Review due</span>{/if}
							</div>
						</div>
						{#if d.rule && d.rule.trim() !== d.title.trim()}
							<p class="dec-rule">{d.rule}</p>
						{/if}
						<div class="dec-meta">
							<span>{scopeLabel(d)}</span>
							{#if d.owner_name}<span>{d.owner_name}</span>{/if}
							{#if d.decided_on}<span>{formatDate(d.decided_on, data.today)}</span>{/if}
							{#if total > 0}<span class="dec-votes">{d.agree_count ?? 0} Yes · {d.tweak_count ?? 0} Refine · {d.disagree_count ?? 0} No</span>
							{:else if d.vote_summary}<span class="dec-votes">{formatVoteSummary(d.vote_summary)}</span>{/if}
						</div>
					</a>
				</li>
			{/each}
		</ul>
	{/if}
{:else}
	<NewDocumentDialog id="new-kb-doc" kbAreas={data.areas.map((a) => a.name)} showAccess={exec} sectionLabel={t.sectionLabel} />

	{#if editingLayout && data.structure}
		<KbLayoutEditor doc={data.structure} base={data.structureBase} errors={form?.layoutErrors ?? []} draft={form?.layoutDraft ?? null} draftNote={form?.layoutNote ?? ''} />
	{:else}
		{#each data.areas as area (area.name)}
			<section class="card kb-area" aria-label={area.name}>
				<h2 class="section-title">{area.name}</h2>
				{#if area.description}<p class="hint kb-area-desc">{area.description}</p>{/if}
				<ul class="kb-list">
					{#each area.pages as p (p.id)}
						<li>
							<a href="/handbook/{p.slug}">{p.title}</a>
							{#if p.doc_kind === 'slides'}<span class="pill">{p.slide_count ? `${p.slide_count} ${p.slide_count === 1 ? 'slide' : 'slides'}` : 'Slides'}</span>{/if}
							{#if p.published}<span class="hint">On the website</span>{/if}
							{#if p.audience === 'execs'}<span class="hint">Execs only</span>{/if}
						</li>
					{/each}
				</ul>
			</section>
		{:else}
			<p class="empty">Nothing here yet.</p>
		{/each}

		{#if data.archive.length}
			<details class="card disclose kb-area" id="archive" open={page.url.hash === '#archive'}>
				<summary>File archive</summary>
				{#each data.archive as group}
					<h3>{group.place}</h3>
					<ul class="kb-list">{#each group.files as file}
						<li><a href="/files/{encodeURIComponent(file.key)}" data-sveltekit-reload>{file.name}</a></li>
					{/each}</ul>
				{/each}
			</details>
		{/if}

		{#if exec && data.removed.length}
			<details class="card disclose kb-new">
				<summary>Removed {t.pageLabel.toLowerCase()}s ({data.removed.length})</summary>
				<ul class="kb-list">
					{#each data.removed as p (p.id)}
						<li class="kb-removed">
							<span>{p.title} <span class="hint">· Removed {formatTimestamp(p.removed_at, data.zone)}</span></span>
							<form method="post" action="?/restore">
								<input type="hidden" name="id" value={p.id} />
								<button class="btn small" aria-label="Put back {p.title}">Put back</button>
							</form>
						</li>
					{/each}
				</ul>
			</details>
		{/if}
	{/if}
{/if}

<style>
	.kb-tabs { display: flex; flex-wrap: wrap; gap: 4px; border-bottom: 1px solid var(--line); padding-bottom: 8px; margin-bottom: 18px; }
	.kb-tab { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 8px; text-decoration: none; color: var(--muted); font: 500 14px/1.2 var(--sans); }
	.kb-tab:hover, .kb-tab[aria-current='page'] { color: var(--fg); background: var(--surface-2); }
	.kb-tab[aria-current='page'] { font-weight: 600; }
	.kb-area, .kb-new { margin-bottom: 16px; max-width: 46rem; }
	.kb-area-desc { margin: -4px 0 12px; }
	.kb-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
	.kb-list li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; min-width: 0; }
	.kb-list a { font-weight: 600; overflow-wrap: anywhere; }
	.kb-removed { justify-content: space-between; }
	.dec-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 16px; }
	.dec-scope-sel { width: auto; min-width: 140px; }
	.dec-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
	.dec-item { display: grid; gap: 5px; padding: 14px 18px; text-decoration: none; color: inherit; }
	.dec-item:hover { border-color: var(--line-strong); background: var(--raised); }
	.dec-item.past { opacity: 0.72; }
	.dec-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
	.dec-badges { display: flex; align-items: center; gap: 6px; flex: none; }
	.dec-title { font-weight: 600; font-size: 1rem; color: var(--fg); line-height: 1.35; }
	.dec-rule { margin: 0; font-size: 0.88rem; color: var(--muted); display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
	.dec-meta { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 0.8rem; color: var(--muted); }
	.dec-votes { margin-left: auto; color: var(--faint); font-variant-numeric: tabular-nums; }
</style>
