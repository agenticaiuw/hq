<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import KnowledgeFields from '$lib/components/KnowledgeFields.svelte';
	import PageHead from '$lib/components/PageHead.svelte';
	import { formatDate, formatTimeRange } from '$lib/dates';
	import { meetingTeams, stripTeamPrefix, teamNames, type MeetingListRow } from '$lib/meetings';
	import { canAssign } from '$lib/perm';
	import { teamTone } from '$lib/ui';
	import type { ActionData, PageData } from './$types';

	let { data, form }: { data: PageData; form?: ActionData } = $props();
	const v = $derived(data.viewer);
	const today = $derived(data.today);
	let teamCount = $derived(data.selectedTeams.length);

	function tabHref(nextView: 'upcoming' | 'past') {
		const params = new URLSearchParams(page.url.searchParams);
		if (nextView === 'upcoming') params.delete('view');
		else params.set('view', 'past');
		return `/meetings${params.size ? `?${params}` : ''}`;
	}

	function filter(e: Event) {
		const formEl = e.currentTarget as HTMLFormElement;
		teamCount = formEl.querySelectorAll('input[name="team"]:checked').length;
		const params = new URLSearchParams(new FormData(formEl) as unknown as Record<string, string>);
		if (!params.get('kind')) params.delete('kind');
		if (params.get('view') !== 'past') params.delete('view');
		goto(`/meetings${params.size ? `?${params}` : ''}`, { replaceState: true, keepFocus: true, noScroll: true });
	}
</script>

{#snippet attendance(m: MeetingListRow)}
	{#if !m.marked}<span class="muted">Not taken</span>{:else}{m.kind === 'event' ? `${m.present} came` : `${m.present}/${m.marked} present`}{/if}
{/snippet}

{#snippet table(rows: MeetingListRow[], ahead: boolean)}
	<div class="table-wrap">
		<table class="table">
			<thead>
				<tr>
					<th>Team</th>
					<th>Title</th>
					<th>Date &amp; time</th>
					{#if ahead}
						<th>Location</th>
					{:else}
						<th>Attendance</th>
						<th>Action items</th>
					{/if}
				</tr>
			</thead>
			<tbody>
				{#each rows as m (m.id)}
					{@const label = m.all_leads ? 'All Leads' : m.kind === 'event' ? 'Club event' : teamNames(m)}
					<tr>
						<td class="team-tags nowrap">
							{#if m.all_leads}
								<a href="/teams/leads" class="tag {teamTone('All Leads', 'all_leads')}" style="text-decoration: none;">All Leads</a>
							{:else if m.kind === 'event'}
								<span class="tag {teamTone('Club event', 'event')}">Club event</span>
							{:else}
								{#each meetingTeams(m) as t}<a href="/teams/{t.id}" class="tag {teamTone(t.name, t.kind)}" style="text-decoration: none;">{t.name}</a>{/each}
							{/if}
						</td>
						<td><a href="/meetings/{m.id}">{stripTeamPrefix(m.title, label, !!m.all_leads)}</a></td>
						<td class="nowrap">
							<div>{formatDate(m.date, today)}</div>
							{#if m.time}<div class="hint">{formatTimeRange(m.time, m.end_time)}</div>{/if}
						</td>
						{#if ahead}
							<td class="clip">{#if m.location}{m.location}{:else}<span class="muted">—</span>{/if}</td>
						{:else}
							<td><a href="/meetings/{m.id}?view=attendance">{@render attendance(m)}</a></td>
							<td>{#if m.actions}<a href="/meetings/{m.id}#actions">{m.actions - m.open_actions}/{m.actions} done</a>{:else}<span class="muted">None</span>{/if}</td>
						{/if}
					</tr>
				{/each}
			</tbody>
		</table>
	</div>
{/snippet}

<PageHead title="Meetings / Events">
	{#snippet actions()}
		{#if canAssign(v)}
			<a class="btn" href="/meetings/new?kind=event">New event</a>
			<a class="btn primary" href="/meetings/new">New meeting</a>
		{/if}
	{/snippet}
</PageHead>

<div class="me-bar">
	<nav class="seg" aria-label="Timeframe">
		<a href={tabHref('upcoming')} aria-current={data.view === 'upcoming' ? 'page' : undefined}>Upcoming{#if data.upcomingCount}{' '}({data.upcomingCount}){/if}</a>
		<a href={tabHref('past')} aria-current={data.view === 'past' ? 'page' : undefined}>Past{#if data.pastCount}{' '}({data.pastCount}){/if}</a>
	</nav>
	<form method="get" action="/meetings" class="me-filters" onchange={filter} onsubmit={(e) => e.preventDefault()}>
		{#if data.view === 'past'}<input type="hidden" name="view" value="past" />{/if}
		<div class="seg" aria-label="Event type">
			<label><input type="radio" name="kind" value="" checked={!data.events} /><span>All</span></label>
			<label><input type="radio" name="kind" value="event" checked={data.events} /><span>Club events</span></label>
		</div>
		<details class="menu team-filter-menu">
			<summary class="btn">{teamCount ? `Teams (${teamCount})` : 'All teams'} ▾</summary>
			<div class="menu-panel team-filter-panel" aria-label="Filter by teams">
				{#each data.teams as t (t.id)}
					<label class="check"><input type="checkbox" name="team" value={String(t.id)} checked={data.selectedTeams.includes(t.id)} /><span>{t.name}</span></label>
				{/each}
			</div>
		</details>
		<noscript><button class="btn small">Apply</button></noscript>
	</form>
</div>

<div id="meeting-filter-results" aria-live="polite">
	{#if data.view === 'upcoming'}
		{#if data.soon.length}{@render table(data.soon, true)}{:else}<p class="empty">{data.later.length ? 'Nothing in the next three weeks.' : 'Nothing scheduled.'}</p>{/if}
		{#if data.later.length > 0}
			<details class="more">
				<summary>{data.later.length} more after {formatDate(data.cutoff, today)}</summary>
				{@render table(data.later, true)}
			</details>
		{/if}
	{:else}
		{#if data.past.length}{@render table(data.past, false)}{:else}<p class="empty">No past meetings or events.</p>{/if}
	{/if}
</div>

{#if data.eventsField}
	<details class="disclose" style="margin-top: 24px;" open={page.url.searchParams.get('field') === 'events' || !!form}>
		<summary>Website events</summary>
		<KnowledgeFields field={data.eventsField} here="/meetings" action="/meetings" live={data.live} result={form ?? null} />
	</details>
{/if}

<style>
	.me-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; margin-bottom: 18px; }
	.me-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
</style>
