<script lang="ts">
	import { onDestroy } from 'svelte';
	import { browser } from '$app/environment';
	import { deserialize } from '$app/forms';
	import { replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { surveyPath } from '$lib/ui';
	import Backlinks from '$lib/components/Backlinks.svelte';
	import CommentThread from '$lib/components/CommentThread.svelte';
	import CommitHistory from '$lib/components/CommitHistory.svelte';
	import Field from '$lib/components/Field.svelte';
	import KbLayoutEditor from '$lib/components/KbLayoutEditor.svelte';
	import KnowledgeFields from '$lib/components/KnowledgeFields.svelte';
	import KnowledgeSocial from '$lib/components/KnowledgeSocial.svelte';
	import Markdown from '$lib/components/Markdown.svelte';
	import PageHead from '$lib/components/PageHead.svelte';
	import SlideDeckStage from '$lib/components/slides/SlideDeckStage.svelte';
	import TeamStructure from '$lib/components/TeamStructure.svelte';
	import { formatTimestamp } from '$lib/dates';
	import { hasDocTabs, parseDocTabs, serializeDocTabs, type DocTab } from '$lib/doc-html';
	import { fillLive, hasLive, move } from '$lib/site';
	import { isExec } from '$lib/perm';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form?: ActionData } = $props();
	const p = $derived(data.page);
	const shown = $derived(data.shown);
	const here = $derived(`/handbook/${p.slug}`);
	const canEdit = $derived(data.editable && !data.old);
	const exec = $derived(isExec(data.viewer));
	const canEditSettings = $derived(exec && !data.old);
	const isSlides = $derived(data.docKind === 'slides');
	const backTeam = $derived(data.team ?? data.ownerTeam);
	const hasBlocks = $derived(data.fields.length > 0 || !!data.teamWebsite);
	const editingText = $derived(!isSlides && canEdit && (page.url.searchParams.has('edit') || !!form?.duplicate));
	const editingLayout = $derived(canEditSettings && (page.url.searchParams.has('layout') || !!form?.layoutErrors));
	const editing = $derived(editingText || editingLayout);
	const t = $derived(data.terminology);

	let draft = $state<string | null>(null);
	let latestBaseId = $state(0);
	let lastSavedBody = $state('');
	let autosaveState = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
	let autosaveError = $state('');
	let autosaveDuplicate = $state<{ fact: string; href: string; title: string } | null>(null);
	let restoredNotice = $state(false);
	let rawMode = $state(false);
	let activeTabId = $state('');
	let editTabs = $state<DocTab[]>([]);
	let useTabMarkers = $state(false);
	let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
	let inFlight = false;
	const storageKey = $derived(`hub_kb_draft:${p.id}`);

	const storage = (fn: () => string | null | void) => {
		if (!browser) return null;
		try { return fn() ?? null; } catch { return null; }
	};

	function hydrateTabs(raw: string) {
		useTabMarkers = hasDocTabs(raw);
		const tabs = parseDocTabs(raw);
		editTabs = tabs;
		const urlTab = page.url.searchParams.get('tab') ?? '';
		activeTabId = tabs.some((x) => x.id === urlTab) ? urlTab : (tabs[0]?.id ?? 'main');
	}

	$effect(() => {
		const key = `hub_kb_draft:${p.id}`;
		latestBaseId = data.latestId ?? 0;
		lastSavedBody = data.latestBody;
		autosaveState = 'idle';
		autosaveError = '';
		autosaveDuplicate = null;
		restoredNotice = false;
		rawMode = hasLive(data.latestBody);
		const raw = storage(() => localStorage.getItem(key));
		const saved = raw ? (JSON.parse(raw) as { body?: string }) : null;
		let restoredDraft: string | null = null;
		if (typeof saved?.body === 'string' && saved.body.trim() !== data.latestBody.trim()) {
			restoredDraft = saved.body;
			restoredNotice = true;
		} else if (raw) {
			storage(() => { localStorage.removeItem(key); });
		}
		draft = restoredDraft;
		hydrateTabs(restoredDraft ?? form?.draft ?? (editingText ? data.latestBody : (shown?.body ?? '')));
	});

	const viewTabs = $derived(parseDocTabs(shown?.body ?? ''));
	const currentTabs = $derived(editingText ? editTabs : viewTabs);
	const currentTab = $derived(currentTabs.find((x) => x.id === activeTabId) ?? currentTabs[0] ?? { id: 'main', title: 'Main', body: '' });
	const showTabRail = $derived(editingText || viewTabs.length > 1);
	const currentText = $derived(draft ?? form?.draft ?? data.latestBody);
	const textDirty = $derived(currentText.replace(/\r\n/g, '\n').trim() !== lastSavedBody.replace(/\r\n/g, '\n').trim());

	function selectTab(id: string) {
		activeTabId = id;
		if (!browser) return;
		const u = new URL(page.url);
		if (currentTabs.length > 1) u.searchParams.set('tab', id);
		else u.searchParams.delete('tab');
		try { replaceState(u, page.state); } catch {}
	}

	function commitDraft(value: string, immediate = false) {
		draft = value;
		autosaveState = 'idle';
		autosaveError = '';
		autosaveDuplicate = null;
		storage(() => { localStorage.setItem(storageKey, JSON.stringify({ body: value, base: latestBaseId, at: Date.now() })); });
		if (autosaveTimer) clearTimeout(autosaveTimer);
		autosaveTimer = setTimeout(() => void runAutosave(false), immediate ? 250 : 1200);
	}

	function syncFromTabs(immediate = false) {
		commitDraft(serializeDocTabs(editTabs, useTabMarkers || editTabs.length > 1), immediate);
	}

	function onTabBodyChange(tabId: string, body: string, immediate = false) {
		const idx = editTabs.findIndex((x) => x.id === tabId);
		if (idx < 0) return;
		editTabs[idx].body = body;
		syncFromTabs(immediate);
	}

	function addTab() {
		if (!useTabMarkers && editTabs.length === 1 && editTabs[0].id === 'main') {
			editTabs[0] = { id: 'overview', title: p.title.slice(0, 40) || 'Overview', body: editTabs[0].body };
		}
		useTabMarkers = true;
		let n = editTabs.length + 1;
		while (editTabs.some((x) => x.id === `tab-${n}`)) n++;
		const next: DocTab = { id: `tab-${n}`, title: `Tab ${n}`, body: '' };
		editTabs = [...editTabs, next];
		selectTab(next.id);
		syncFromTabs(true);
	}

	function removeTab(idx: number) {
		if (editTabs.length <= 1) return;
		if (editTabs[idx].body.trim() && !confirm(`Delete tab “${editTabs[idx].title}”?`)) return;
		const removedId = editTabs[idx].id;
		editTabs = editTabs.filter((_, i) => i !== idx);
		if (activeTabId === removedId) selectTab(editTabs[Math.max(0, idx - 1)].id);
		syncFromTabs(true);
	}

	function moveTab(idx: number, delta: -1 | 1) {
		move(editTabs, idx, delta);
		editTabs = [...editTabs];
		syncFromTabs(true);
	}

	async function runAutosave(keepalive = false) {
		if (!browser || !editingText || !canEdit) return;
		if (!textDirty) { storage(() => { localStorage.removeItem(storageKey); }); return; }
		if (inFlight && !keepalive) return;
		inFlight = true;
		autosaveState = 'saving';
		autosaveError = '';
		autosaveDuplicate = null;
		try {
			const res = await fetch(`${here}?/autosave`, {
				method: 'POST',
				body: new URLSearchParams({ body: currentText, base: String(latestBaseId) }),
				headers: { accept: 'application/json' },
				keepalive
			});
			const parsed = deserialize(await res.text());
			const payload = (parsed.type === 'success' || parsed.type === 'failure' ? parsed.data : null) as
				| { ok?: boolean; latestId?: number; error?: string; duplicate?: { fact: string; href: string; title: string } }
				| null;
			if (parsed.type === 'success' && payload?.ok) {
				if (typeof payload.latestId === 'number') latestBaseId = payload.latestId;
				lastSavedBody = currentText;
				autosaveState = 'saved';
				restoredNotice = false;
				storage(() => { localStorage.removeItem(storageKey); });
			} else if (payload?.duplicate) {
				autosaveState = 'error';
				autosaveDuplicate = payload.duplicate;
			} else {
				autosaveState = 'error';
				autosaveError = payload?.error === 'stale' ? 'Someone else updated this page. Reload to see changes.' : 'Autosave failed — click Save.';
			}
		} catch {
			autosaveState = 'error';
			autosaveError = 'Offline — draft backed up locally.';
		} finally {
			inFlight = false;
		}
	}

	$effect(() => {
		if (!browser || !editingText || !canEdit) return;
		const flush = () => {
			if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; }
			if (textDirty) void runAutosave(true);
		};
		const onVis = () => { if (document.hidden) flush(); };
		window.addEventListener('pagehide', flush);
		document.addEventListener('visibilitychange', onVis);
		return () => { window.removeEventListener('pagehide', flush); document.removeEventListener('visibilitychange', onVis); };
	});

	onDestroy(() => { if (autosaveTimer) clearTimeout(autosaveTimer); });
	const confirmDiscard = () => { if (textDirty) void runAutosave(true); };
</script>

<div class="kb-crumb">
	{#if backTeam && backTeam.name.toLowerCase() !== p.title.toLowerCase()}<a class="hint" href="/teams/{backTeam.id}">← {backTeam.name}</a><span class="hint" aria-hidden="true">/</span>{/if}
	<a class="hint" href="/handbook">← {t.hubLabel}</a>
</div>

<PageHead eyebrow={isSlides ? 'Slides' : backTeam && p.area.toLowerCase() === backTeam.name.toLowerCase() ? undefined : p.area} title={p.title} sub={p.audience === 'execs' ? 'Execs only' : undefined}>
	{#snippet actions()}
		{#if editing}
			<a class="btn ghost" href={currentTabs.length > 1 ? `${here}?tab=${encodeURIComponent(currentTab.id)}` : here} onclick={confirmDiscard}>Done</a>
		{:else}
			{#if !isSlides && !data.old}<a class="btn ghost" href="{here}/document.pdf?download=1" download data-sveltekit-reload>Export PDF</a>{/if}
			{#if data.team && !data.old}<a class="btn" href="/teams/{data.team.id}/document.md" download data-sveltekit-reload>Download .md</a>{/if}
			{#if canEditSettings}<a class="btn ghost" href="{here}?layout">Settings</a>{/if}
			{#if canEdit && !hasBlocks && !isSlides}<a class="btn primary" href="{here}?edit{currentTabs.length > 1 ? `&tab=${encodeURIComponent(currentTab.id)}` : ''}">Edit</a>{/if}
		{/if}
	{/snippet}
</PageHead>

{#if data.old}<p class="card handbook-old">Older version. <a href={here}>Current {t.pageLabel.toLowerCase()}</a></p>{/if}

{#snippet blocks(open: boolean, embedded: boolean)}
	{#if data.teamWebsite}<KnowledgeFields teamWebsite={data.teamWebsite} {here} live={data.live} canSeeHistory={data.canSeeWebsiteHistory} teamResult={form?.teamWebsite ?? null} {open} {embedded} guard={open ? confirmDiscard : undefined} />{/if}
	{#each data.fields as field (field.section.key)}<KnowledgeFields {field} {here} live={data.live} result={form?.sectionKey === field.section.key ? form : null} {open} {embedded} guard={open ? confirmDiscard : undefined} />{/each}
{/snippet}

{#snippet tabRail(editable: boolean)}
	<aside class="doc-tabs" aria-label="Document tabs">
		<div class="doc-tabs-head">
			<span>Tabs</span>
			{#if editable}<button type="button" class="link-btn small" onclick={addTab}>+ Add tab</button>{/if}
		</div>
		<ul class="doc-tab-list">
			{#each currentTabs as tab, i (tab.id)}
				{@const active = tab.id === currentTab.id}
				<li class="doc-tab-row" class:active>
					{#if editable && active}
						<input class="doc-tab-in" value={tab.title} maxlength={60} aria-label="Tab name" oninput={(e) => { editTabs[i].title = e.currentTarget.value; useTabMarkers = true; syncFromTabs(); }} />
						<div class="doc-tab-tools">
							{#if currentTabs.length > 1}
								<button type="button" class="dt-btn" disabled={i === 0} onclick={() => moveTab(i, -1)} aria-label="Move up">↑</button>
								<button type="button" class="dt-btn" disabled={i === currentTabs.length - 1} onclick={() => moveTab(i, 1)} aria-label="Move down">↓</button>
								<button type="button" class="dt-btn bad" onclick={() => removeTab(i)} aria-label="Remove tab">×</button>
							{/if}
						</div>
					{:else}
						<button type="button" class="doc-tab-btn" aria-current={active ? 'page' : undefined} onclick={() => selectTab(tab.id)}>{tab.title}</button>
					{/if}
				</li>
			{/each}
		</ul>
	</aside>
{/snippet}

{#if editingLayout && canEditSettings && data.structure}
	<div class="kb-edit">
		<div class="card"><KbLayoutEditor doc={data.structure} pageId={p.id} base={data.structureBase} action="{here}?/layout" errors={form?.layoutErrors ?? []} draft={form?.layoutDraft ?? null} draftNote={form?.layoutNote ?? ''} /></div>
		{#if data.team && canEdit}
			<form method="post" action="/teams/{data.team.id}?/profile" class="card kb-team-links">
				<input type="hidden" name="back" value={here} />
				<h2>Team links</h2>
				<div class="form-grid">
					<Field label="Discord"><input type="url" name="discord" value={data.team.discord_url ?? ''} maxlength={2048} placeholder="https://discord.gg/…" /></Field>
					<Field label="GitHub"><input type="url" name="github" value={data.team.github_url ?? ''} maxlength={2048} placeholder="https://github.com/…" /></Field>
					{#if data.teamHasBoardBookings}<input type="hidden" name="cal" value={data.team.cal_url ?? ''} />{:else}<Field label="Booking link"><input type="url" name="cal" value={data.team.cal_url ?? ''} maxlength={2048} placeholder="https://cal.com/…" /></Field>{/if}
					<div class="wide"><button class="btn small primary">Save links</button></div>
				</div>
			</form>
		{/if}
		{#if exec && !data.old && !data.fields.length && !data.team}
			<form method="post" action="{here}?/remove" class="kb-more" onsubmit={(e) => { if (!confirm(`Remove “${p.title}”?`)) e.preventDefault(); }}>
				<button class="btn small danger">Remove {t.pageLabel.toLowerCase()}</button>
			</form>
		{/if}
	</div>
{:else if isSlides}
	<SlideDeckStage slug={p.slug} title={p.title} initialSlides={data.slides} canEdit={canEdit} pdfUrl="{here}/slides.pdf?download=1" />
{:else if editingText}
	<div class="doc-shell" class:has-rail={showTabRail}>
		{#if showTabRail}{@render tabRail(true)}{/if}
		<form id="kb-doc-form" method="post" action="{here}?/save" class="card stack doc-main" onsubmit={() => { if (autosaveTimer) { clearTimeout(autosaveTimer); autosaveTimer = null; } storage(() => { localStorage.removeItem(storageKey); }); }}>
			<input type="hidden" name="base" value={String(latestBaseId)} />
			<input type="hidden" name="body" value={currentText} />
			{#if form?.duplicate || autosaveDuplicate}
				{@const dup = form?.duplicate ?? autosaveDuplicate}
				<p role="alert" class="callout bad">“{dup?.fact}” already appears in <a href={dup?.href}>{dup?.title}</a>. Link to that source instead.</p>
			{/if}
			{#if autosaveError}<p role="alert" class="callout bad">{autosaveError}</p>{/if}
			{#if restoredNotice}<p class="hint">Restored unsaved draft from this browser.</p>{/if}
			<div class="doc-ed-bar">
				{#if currentTabs.length > 1}<strong class="doc-tab-heading">{currentTab.title}</strong>{/if}
				{#if p.slug === 'what-we-are'}<a class="web-badge" href="https://agenticaiuw.com/#who-heading" target="_blank" rel="noopener noreferrer">On website ↗</a>{/if}
				<div class="doc-ed-meta">
					{#if autosaveState === 'saving'}<span class="hint">Saving…</span>
					{:else if autosaveState === 'saved'}<span class="hint">Saved</span>
					{:else if textDirty}<span class="hint">Unsaved</span>{/if}
					{#if !hasLive(currentText)}<button type="button" class="link-btn small" onclick={() => (rawMode = !rawMode)}>{rawMode ? 'Rich editor' : 'Markdown'}</button>{/if}
				</div>
			</div>
			{#if rawMode || hasLive(currentText)}
				<textarea class="doc-raw" maxlength={100000} value={currentTab.body} oninput={(e) => onTabBodyChange(currentTab.id, e.currentTarget.value)}></textarea>
			{:else}
				{#key currentTab.id}
					{#await import('$lib/components/AgendaDocEditor.svelte')}
						<p class="hint">Loading editor…</p>
					{:then { default: AgendaDocEditor }}
						<AgendaDocEditor
							mode="doc"
							teamId={p.owner_team_id ?? data.team?.id ?? 0}
							value={currentTab.body}
							placeholder="Start writing… (type / to insert links or formatting)"
							onChange={(html, imm) => onTabBodyChange(currentTab.id, html, imm)}
							onSaveNow={() => void runAutosave(false)}
						/>
					{/await}
				{/key}
			{/if}
			<div class="doc-save-bar">
				<input name="note" maxlength={200} placeholder="Change note (optional)" />
				<button class="btn primary small">Save</button>
			</div>
		</form>
	</div>
{:else if shown?.body.trim() || data.team || data.fields.length || data.teamWebsite || !data.social}
	<div class="doc-shell" class:has-rail={showTabRail}>
		{#if showTabRail}{@render tabRail(false)}{/if}
		<article class="card handbook doc-main">
			{@render blocks(false, true)}
			{#if shown?.body.trim() || data.team || (!data.fields.length && !data.teamWebsite)}
				<section class="kb-prose-section" class:has-top-blocks={hasBlocks} id="doc">
					{#if hasBlocks || p.slug === 'what-we-are' || viewTabs.length > 1}
						<header class="kb-prose-head">
							<div class="kb-prose-title-row">
								<h2>{viewTabs.length > 1 ? currentTab.title : data.team ? `${data.team.name} document` : p.title}</h2>
								{#if p.slug === 'what-we-are'}<a class="web-badge" href="https://agenticaiuw.com/#who-heading" target="_blank" rel="noopener noreferrer">On website ↗</a>{/if}
							</div>
							{#if canEdit && hasBlocks}<a class="btn small" href="{here}?edit#doc">Edit</a>{/if}
						</header>
					{/if}
					{#if currentTab.body.trim()}<Markdown text={fillLive(currentTab.body, data.live)} />
					{:else}<p class="muted">{data.team ? 'No team document yet.' : 'Nothing here yet.'}</p>{/if}
				</section>
			{/if}
		</article>
	</div>
{/if}

{#if data.team && data.teamStructure && !editing && !data.old}
	<div class="kb-structure">
		<TeamStructure team={data.team} members={data.teamStructure.members} subteams={data.teamStructure.subteams} subRoster={data.teamStructure.subRoster} root="/teams/{data.team.id}" showManageLink />
	</div>
{/if}
{#if data.clubNeedsSurvey && !editing}
	<section class="card kb-forms">
		<h2 class="section-title">Forms</h2>
		<div class="kb-form-row">
			<a href={surveyPath}>{data.clubNeedsSurvey.title}</a>
			{#if data.clubNeedsSurvey.responseCount !== null}<span class="hint">{data.clubNeedsSurvey.responseCount} responses</span>{/if}
		</div>
	</section>
{/if}
{#if data.social && !editing}<KnowledgeSocial data={data.social} />{/if}
{#if !editing && !data.old}<CommentThread comments={data.comments} viewer={data.viewer} timeZone={data.zone} fullWidth />{/if}
{#if !editing}<Backlinks items={data.backlinks} />{/if}
{#if data.commits.length && !editing}<CommitHistory commits={data.commits} zone={data.zone} {here} currentId={shown?.id ?? null} latestId={data.latestId} />{/if}

<style>
	.kb-crumb, .kb-prose-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	.doc-shell { display: grid; gap: 18px; align-items: start; }
	.doc-shell.has-rail { grid-template-columns: 220px minmax(0, 1fr); }
	.doc-main { min-width: 0; max-width: none; }
	.doc-tabs { position: sticky; top: 18px; display: grid; gap: 8px; }
	.doc-tabs-head { display: flex; align-items: center; justify-content: space-between; font-size: 0.78rem; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); padding: 0 4px; }
	.doc-tab-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
	.doc-tab-row { display: flex; align-items: center; gap: 4px; border-radius: 9px; border: 1px solid transparent; }
	.doc-tab-row.active { background: var(--raised); border-color: var(--line-strong); }
	.doc-tab-btn { width: 100%; text-align: left; padding: 8px 11px; border: 0; border-radius: 8px; background: transparent; color: var(--muted); font: 500 0.88rem/1.3 var(--sans); cursor: pointer; overflow-wrap: anywhere; }
	.doc-tab-btn:hover { color: var(--fg); background: var(--surface-2); }
	.doc-tab-row.active .doc-tab-btn { color: var(--fg); font-weight: 600; }
	.doc-tab-in { flex: 1; min-width: 0; border: 0; background: transparent; padding: 7px 9px; font: 600 0.88rem/1.3 var(--sans); color: var(--fg); box-shadow: none; }
	.doc-tab-in:focus { outline: none; box-shadow: none; }
	.doc-tab-tools { display: inline-flex; padding-right: 4px; }
	.dt-btn { border: 0; background: transparent; color: var(--muted); cursor: pointer; padding: 3px 4px; font-size: 0.78rem; border-radius: 5px; }
	.dt-btn:hover:not(:disabled) { color: var(--fg); background: var(--surface-3); }
	.dt-btn.bad:hover { color: var(--danger); }
	.dt-btn:disabled { opacity: 0.3; cursor: default; }
	.doc-ed-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
	.doc-ed-meta { margin-left: auto; display: flex; align-items: center; gap: 10px; }
	.doc-tab-heading { font-size: 1.05rem; }
	.doc-raw { min-height: 360px; font-family: var(--mono); font-size: 0.9rem; line-height: 1.55; }
	.doc-save-bar { display: flex; gap: 8px; align-items: center; padding-top: 8px; border-top: 1px solid var(--line); }
	.doc-save-bar input { flex: 1; min-width: 0; }
	.kb-structure { margin-top: 16px; }
	.kb-team-links, .kb-forms, .kb-more { margin-top: 16px; max-width: 46rem; }
	.kb-team-links { display: grid; gap: 12px; }
	.kb-edit :global(.topic-field), .kb-edit .kb-team-links { max-width: none; }
	.kb-team-links h2, .kb-prose-head h2 { margin: 0; font-size: 1.18rem; }
	.kb-form-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
	.kb-form-row a { font-weight: 600; }
	.kb-prose-section.has-top-blocks { margin-top: 1.5rem; padding-top: 1.35rem; border-top: 1px solid var(--line); }
	.kb-prose-head { display: flex; align-items: center; justify-content: space-between; gap: 0.75rem; flex-wrap: wrap; margin-bottom: 0.9rem; }
	.web-badge { display: inline-flex; align-items: center; height: 22px; padding: 0 9px; border-radius: 999px; background: color-mix(in srgb, var(--good) 14%, var(--surface-2)); border: 1px solid color-mix(in srgb, var(--good) 32%, var(--line)); color: var(--good); font-size: 11.5px; font-weight: 600; text-decoration: none; white-space: nowrap; }
	@media (max-width: 760px) {
		.doc-shell.has-rail { grid-template-columns: minmax(0, 1fr); }
		.doc-tabs { position: static; }
		.doc-tab-list { display: flex; overflow-x: auto; gap: 6px; padding-bottom: 2px; }
		.doc-tab-row { flex: none; background: var(--surface); border-color: var(--line); }
	}
</style>
