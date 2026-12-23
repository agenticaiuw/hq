<script lang="ts">
	import { enhance } from '$app/forms';
	import PageHead from '$lib/components/PageHead.svelte';
	import { formatTimestamp } from '$lib/dates';
	import { OUTREACH_LABEL } from '$lib/ui';
	import type { HistoryEntry } from './+page.server';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	type Filter = 'all' | HistoryEntry['category'];
	let filter = $state<Filter>('all');
	let query = $state('');

	const TABS: [Filter, string][] = [['all', 'All'], ['outreach', OUTREACH_LABEL], ['knowledge', 'Knowledge base'], ['meeting', 'Meetings'], ['task', 'Tasks'], ['other', 'Other']];
	const counts = $derived.by(() => {
		const c: Record<Filter, number> = { all: data.entries.length, outreach: 0, knowledge: 0, meeting: 0, task: 0, other: 0 };
		for (const e of data.entries) c[e.category] += 1;
		return c;
	});
	const visible = $derived.by(() => {
		const q = query.trim().toLowerCase();
		return data.entries.filter(
			(e) =>
				(filter === 'all' || e.category === filter) &&
				(!q || [e.summary, e.editor_name, e.badge, e.meta, e.payloadPreview].some((s) => s.toLowerCase().includes(q)))
		);
	});
</script>

<div class="stack" style="max-width:920px;">
	<PageHead title="Edit history" />
	<div class="h-ctl">
		<div class="seg h-tabs" role="group" aria-label="Filter edit history">
			{#each TABS as [key, label]}
				<button type="button" class:active={filter === key} onclick={() => (filter = key)}>{label} ({counts[key]})</button>
			{/each}
		</div>
		<input type="search" bind:value={query} placeholder="Search edits…" aria-label="Search edit history" style="flex:1 1 220px;max-width:320px;" />
	</div>

	{#if visible.length}
		<section class="card">
			<ul class="h-list">
				{#each visible as e (e.uid)}
					<li class="h-item">
						<div class="h-main">
							<div class="h-top">
								<span class="tag" style="font-size:.72rem;">{e.badge}</span>
								{#if e.href}<a href={e.href} class="h-sum">{e.summary}</a>{:else}<strong class="h-sum">{e.summary}</strong>{/if}
							</div>
							<div class="muted small">{[e.editor_name, formatTimestamp(e.created_at, data.zone), e.meta].filter(Boolean).join(' · ')}</div>
							{#if e.payloadPreview}<p class="muted small" style="margin:2px 0 0;overflow-wrap:anywhere;">{e.payloadPreview}</p>{/if}
						</div>
						{#if e.restorable}
							<form method="post" action="?/restoreOutreach" use:enhance onsubmit={(ev) => !confirm(`Restore this ${OUTREACH_LABEL} record to before this edit?`) && ev.preventDefault()}>
								<input type="hidden" name="history_id" value={e.history_id} />
								<button class="btn small">Restore</button>
							</form>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{:else}
		<p class="empty">{query.trim() || filter !== 'all' ? 'No matching edits.' : 'No edits recorded yet.'}</p>
	{/if}
</div>

<style>
	.h-ctl { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; }
	.h-tabs { display: inline-flex; flex-wrap: wrap; padding: 2px; gap: 2px; }
	.h-tabs button { border: 0; background: transparent; color: var(--muted); font: 600 0.8rem/1.2 var(--sans); padding: 6px 10px; border-radius: 7px; cursor: pointer; white-space: nowrap; }
	.h-tabs button.active { background: var(--raised); color: var(--fg); }
	.h-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
	.h-item { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: color-mix(in srgb, var(--surface-2) 45%, var(--bg)); }
	.h-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 320px; }
	.h-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; }
	.h-sum { color: var(--fg); font-weight: 600; font-size: 0.93rem; text-decoration: none; overflow-wrap: anywhere; }
	a.h-sum:hover { text-decoration: underline; }
</style>
