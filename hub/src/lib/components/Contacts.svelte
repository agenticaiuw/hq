<script lang="ts">
	import { page } from '$app/state';
	import { submitOnSelect } from '$lib/actions.js';
	import type { BulkField, ContactsSection } from '$lib/server/outreach';
	import { isPriorityOutreach, OUTREACH_LABEL, outreachStatusTone } from '$lib/ui';
	import OutreachFields from './OutreachFields.svelte';

	let { data, root }: { data: ContactsSection; root: string } = $props();
	const f = $derived(data.filter);
	const filtered = $derived(!!(f.q || f.scope || f.kind));

	let viewMode = $state<'priority' | 'all'>('priority');
	$effect(() => {
		const p = page.url.searchParams.get('contact_view');
		if (p === 'all' || p === 'priority') viewMode = p;
	});

	type ContactRow = ContactsSection['rows'][number];
	const hasOutcome = (r: ContactRow) => isPriorityOutreach(r, !!(r.requests?.length || r.people?.length || r.hasActivity));
	const outcomeRows = $derived(data.rows.filter(hasOutcome));
	const displayedRows = $derived(viewMode === 'priority' ? outcomeRows : data.rows);

	let selectMode = $state(false);
	let selected = $state<number[]>([]);
	let lastIndex = $state<number | null>(null);
	let bulkField = $state<BulkField>('kind');
	let bulkValue = $state('');

	const visibleIds = $derived(displayedRows.map((r) => r.id));
	const selectedSet = $derived(new Set(selected));
	const activeSelected = $derived(visibleIds.filter((id) => selectedSet.has(id)));
	const selectedRows = $derived(displayedRows.filter((r) => selectedSet.has(r.id)));
	const selecting = $derived(selectMode || activeSelected.length > 0);
	const allSelected = $derived(visibleIds.length > 0 && activeSelected.length === visibleIds.length);
	const someSelected = $derived(activeSelected.length > 0 && activeSelected.length < visibleIds.length);
	const bulkOptions = $derived(
		({ scope: data.options.scopes, status: data.options.statuses, priority: data.options.priorities, kind: data.options.kinds, owner: data.options.owners, region: data.options.regions })[bulkField]
	);

	function toggleRow(id: number, idx: number, checked: boolean, shiftKey: boolean) {
		const next = new Set(activeSelected);
		const [lo, hi] = shiftKey && lastIndex !== null ? [Math.min(lastIndex, idx), Math.max(lastIndex, idx)] : [idx, idx];
		for (let i = lo; i <= hi; i++) checked ? next.add(visibleIds[i]) : next.delete(visibleIds[i]);
		selected = [...next];
		lastIndex = idx;
	}
</script>

{#snippet hiddenFilters()}
	{#each activeSelected as id (id)}<input type="hidden" name="id" value={id} />{/each}
	{#if f.q}<input type="hidden" name="contact_q" value={f.q} />{/if}
	{#if f.scope}<input type="hidden" name="contact_scope" value={f.scope} />{/if}
	{#if f.kind}<input type="hidden" name="contact_kind" value={f.kind} />{/if}
	<input type="hidden" name="contact_view" value={viewMode} />
{/snippet}

<section class="stack" id="contacts">
	<div class="c-head">
		<h2 class="section-title" style="margin:0;">{OUTREACH_LABEL} <span class="count">{displayedRows.length}</span></h2>
		<div class="row" style="flex-wrap:wrap;">
			<div class="seg c-switch" role="group" aria-label="Filter view">
				<button type="button" class:active={viewMode === 'priority'} onclick={() => (viewMode = 'priority')}>Priority ({outcomeRows.length})</button>
				<button type="button" class:active={viewMode === 'all'} onclick={() => (viewMode = 'all')}>All ({filtered ? data.rows.length : data.total})</button>
			</div>
			{#if displayedRows.length}
				<button type="button" class="btn small ghost" onclick={() => (selecting ? ((selected = []), (lastIndex = null), (selectMode = false)) : (selectMode = true))}>
					{selecting ? 'Done' : 'Select'}
				</button>
			{/if}
		</div>
	</div>
	<form class="toolbar" method="get" action={root} use:submitOnSelect>
		<input type="hidden" name="tab" value="contacts" />
		<input type="hidden" name="contact_view" value={viewMode} />
		<select name="contact_scope" aria-label="Scope">
			<option value="" selected={!f.scope}>All (UW &amp; External)</option>
			<option value="UW" selected={f.scope === 'UW'}>Internal (UW)</option>
			<option value="External" selected={f.scope === 'External'}>External</option>
		</select>
		<select name="contact_kind" aria-label="Type">
			<option value="" selected={!f.kind}>All types</option>
			{#each data.options.kinds as k (k)}<option value={k} selected={f.kind === k}>{k}</option>{/each}
		</select>
		<input type="search" name="contact_q" value={f.q} placeholder="Search {OUTREACH_LABEL}…" aria-label="Search {OUTREACH_LABEL}" />
		<button class="btn js-hide">Filter</button>
	</form>
	{#if selecting}
		<div class="c-bulk card" role="region" aria-label="Bulk actions">
			<div class="row">
				<label class="c-check">
					<input type="checkbox" aria-label="Select all" checked={allSelected} indeterminate={someSelected} onchange={(e) => ((selected = e.currentTarget.checked ? [...visibleIds] : []), (lastIndex = null))} />
					<strong>{activeSelected.length ? `${activeSelected.length} selected` : 'Select rows'}</strong>
				</label>
				{#if activeSelected.length}<button type="button" class="link-btn small muted" onclick={() => ((selected = []), (lastIndex = null))}>Clear</button>{/if}
			</div>
			{#if activeSelected.length}
				<div class="row" style="flex-wrap:wrap;">
					{#if selectedRows.some((r) => !hasOutcome(r))}
						<form method="post" action="/outreach?/bulkUpdate" style="display:contents;">
							{@render hiddenFilters()}<input type="hidden" name="field" value="priority" /><input type="hidden" name="value" value="Focus" />
							<button class="btn small primary">Move to priority</button>
						</form>
					{/if}
					{#if selectedRows.some(hasOutcome)}
						<form method="post" action="/outreach?/bulkUpdate" style="display:contents;">
							{@render hiddenFilters()}<input type="hidden" name="field" value="priority" /><input type="hidden" name="value" value="Archive" />
							<button class="btn small">Remove priority</button>
						</form>
					{/if}
				</div>
				<form class="c-bulk-form" method="post" action="/outreach?/bulkUpdate">
					{@render hiddenFilters()}
					<select name="field" aria-label="Field" bind:value={bulkField} onchange={() => (bulkValue = '')}>
						<option value="scope">Internal / External</option>
						<option value="kind">Type</option>
					</select>
					<input name="value" bind:value={bulkValue} list="bulk-outreach-values" placeholder={bulkField === 'scope' ? 'UW or External' : 'New type'} autocomplete="off" />
					<datalist id="bulk-outreach-values">{#each bulkOptions as opt (opt)}<option value={opt}></option>{/each}</datalist>
					<button class="btn small primary">Update</button>
					<button class="btn small danger" formaction="/outreach?/bulkDelete" onclick={(e) => !confirm(`Delete ${activeSelected.length} selected?`) && e.preventDefault()}>Delete</button>
				</form>
			{/if}
		</div>
	{/if}
	{#if displayedRows.length}
		<div class="table-wrap" style="overflow-x:hidden;">
			<table class="table c-table">
				<thead>
					<tr>
						{#if selecting}<th class="c-sel"><input type="checkbox" aria-label="Select all" checked={allSelected} indeterminate={someSelected} onchange={(e) => ((selected = e.currentTarget.checked ? [...visibleIds] : []), (lastIndex = null))} /></th>{/if}
						<th class="c-name">Name</th>
						<th class="wide-only">Notes</th>
						<th class="wide-only c-kind">Type</th>
					</tr>
				</thead>
				<tbody>
					{#each displayedRows as r, i (r.id)}
						<tr class:selectable={selecting} class:selected={selectedSet.has(r.id)} onclick={(e) => {
							if (!selecting || (e.target as HTMLElement)?.closest('input[type="checkbox"]')) return;
							e.preventDefault();
							toggleRow(r.id, i, !selectedSet.has(r.id), e.shiftKey);
						}}>
							{#if selecting}
								<td class="c-sel"><input type="checkbox" aria-label="Select {r.organization || r.name}" checked={selectedSet.has(r.id)} onclick={(e) => toggleRow(r.id, i, e.currentTarget.checked, e.shiftKey)} /></td>
							{/if}
							<td>
								<a href="/outreach/{r.id}">{r.organization || r.name}</a>
								{#if r.amount}<span class="tag c-amt">{r.amount}</span>{/if}
								{#if r.requests?.length}
									<div class="c-pills">
										{#each r.requests as req (req.id)}
											<span class="pill c-st {outreachStatusTone(req.status)}">{[req.title, req.amount, req.status].filter(Boolean).join(' · ')}</span>
										{/each}
									</div>
								{/if}
								{#if r.organization && (r.people?.length || r.name)}
									<div class="muted small">
										{[r.name, ...(r.people ?? []).map((p) => p.name)].filter((n, idx, a) => !!n && a.findIndex((x) => x.toLowerCase() === n.toLowerCase()) === idx).join(', ')}
									</div>
								{/if}
								{#if r.outcome}<div class="mobile-outcome small">{r.outcome}</div>{/if}
							</td>
							<td class="wide-only c-note">{r.outcome || (r.notes ? `${r.notes.slice(0, 140)}${r.notes.length > 140 ? '…' : ''}` : '—')}</td>
							<td class="wide-only c-note">{[r.scope, r.kind].filter(Boolean).join(' · ') || '—'}</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	{:else}
		<p class="empty">{filtered ? 'No entries match.' : 'Nothing here yet.'}</p>
	{/if}
	<details class="card disclose">
		<summary>Add outreach/grant</summary>
		<form method="post" action="/outreach?/add" class="stack">
			<OutreachFields options={data.options} />
			<div><button class="btn primary">Add</button></div>
		</form>
	</details>
</section>

<style>
	.c-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; }
	.c-switch { display: inline-flex; padding: 2px; gap: 2px; }
	.c-switch button { border: 0; background: transparent; color: var(--muted); font: 600 0.8rem/1.2 var(--sans); padding: 6px 10px; border-radius: 7px; cursor: pointer; }
	.c-switch button.active { background: var(--raised); color: var(--fg); }
	.c-amt { margin-left: 6px; color: var(--good); border-color: color-mix(in srgb, var(--good) 40%, var(--line)); background: color-mix(in srgb, var(--good-surface) 75%, transparent); }
	.c-pills { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
	.c-st { white-space: normal; overflow-wrap: anywhere; line-height: 1.3; text-align: left; }
	.c-st.good { color: var(--good); background: var(--good-surface); }
	.c-st.bad { color: var(--danger); background: var(--danger-surface); }
	.c-st.blue { color: var(--blue); background: var(--blue-surface); }
	.c-st.warn { color: var(--warn); background: var(--warn-surface); }
	.c-table { table-layout: fixed; width: 100%; }
	.c-table td, .c-table th { overflow-wrap: anywhere; }
	.c-name { width: 32%; }
	.c-kind { width: 175px; }
	.c-note { white-space: normal; line-height: 1.4; font-size: 13.5px; }
	.mobile-outcome { display: none; margin-top: 4px; color: var(--muted); }
	.c-sel { width: 38px; padding-right: 0; vertical-align: middle; }
	tr.selectable { cursor: pointer; user-select: none; }
	tr.selected td { background: color-mix(in srgb, var(--accent) 12%, transparent); }
	.c-check { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
	.c-check input { width: auto; margin: 0; accent-color: var(--accent, #c5050c); }
	.c-bulk { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; padding: 12px 14px; }
	.c-bulk-form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; flex: 1 1 320px; justify-content: flex-end; }
	.c-bulk-form select, .c-bulk-form input { width: auto; min-height: 32px; padding: 4px 8px; font-size: 14px; }
	.c-bulk-form input { flex: 1 1 160px; max-width: 240px; }
	@media (max-width: 760px) {
		.wide-only { display: none; }
		.c-name { width: auto; }
		.mobile-outcome { display: block; }
		.c-bulk-form { justify-content: flex-start; }
		.c-bulk-form input { max-width: none; }
	}
</style>
