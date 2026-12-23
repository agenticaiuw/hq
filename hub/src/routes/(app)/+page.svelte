<script lang="ts">
	import { attendanceAutosave, backdropClose, opensDialog } from '$lib/actions.js';
	import BoardTaskList from '$lib/components/BoardTaskList.svelte';
	import Field from '$lib/components/Field.svelte';
	import MeetingList from '$lib/components/MeetingList.svelte';
	import NewDocumentDialog from '$lib/components/NewDocumentDialog.svelte';
	import PageHead from '$lib/components/PageHead.svelte';
	import TaskList from '$lib/components/TaskList.svelte';
	import { formatDate, formatTimeRange } from '$lib/dates';
	import { scopeLabel, statusLabel } from '$lib/decisions';
	import { teamNames, titleMentionsTeam } from '$lib/meetings';
	import { isExec } from '$lib/perm';
	import { collapseTasks } from '$lib/ui';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const v = $derived(data.viewer);
	const today = $derived(data.today);
	const overdue = $derived(data.mine.filter((t) => t.due_date < today));
	const thisWeek = $derived(data.mine.filter((t) => t.due_date >= today && t.due_date <= data.weekOut));
	const later = $derived(data.mine.filter((t) => t.due_date > data.weekOut));
	const openCount = $derived(data.mine.length + data.shared.length);
	const overdueCount = $derived(overdue.length + data.shared.filter((t) => t.due_date < today).length);
	const waiting = $derived(collapseTasks(data.assignedByMe, v.id).length + data.boardAssignedByMe.length);
	const liveIds = $derived(new Set(data.liveMeetings.map((m) => m.id)));
	const extraCheckIns = $derived(data.checkIns.filter((c) => !liveIds.has(c.id)));
</script>

<PageHead
	eyebrow={formatDate(today)}
	title={`Hi, ${v.name.split(' ')[0]}`}
	sub={openCount ? `${openCount} open task${openCount === 1 ? '' : 's'}${overdueCount ? `, ${overdueCount} overdue` : ''}` : undefined}
>
	{#snippet actions()}
		<button type="button" class="btn primary" aria-haspopup="dialog" aria-controls="new-doc" use:opensDialog={'new-doc'}>New document</button>
	{/snippet}
</PageHead>

<NewDocumentDialog id="new-doc" kbAreas={data.kbAreas} showAccess={isExec(v)} />

{#if data.liveMeetings.length > 0}
	<div class="stack" style="margin-bottom: 24px;">
		{#each data.liveMeetings as lm (lm.id)}
			{@const ci = data.checkIns.find((c) => c.id === lm.id)}
			{@const lmScope = lm.all_leads ? 'All Leads' : lm.kind === 'event' ? 'Club event' : teamNames(lm)}
			{@const showLmScope = !!lmScope && !titleMentionsTeam(lm.title, lmScope, !!lm.all_leads)}
			<section class="live-hero" aria-label="Meeting happening now">
				<div class="live-main">
					<span class="live-pill"><span class="live-dot" aria-hidden="true"></span>{lm.startingSoon ? 'Starting soon' : 'Happening now'}</span>
					<h2><a href="/meetings/{lm.id}">{lm.title}</a></h2>
					<dl class="meta-list live-dl">
						{#if showLmScope}<dt>{lm.kind === 'event' ? 'Type' : 'Team'}</dt><dd>{lmScope}</dd>{/if}
						{#if lm.time}<dt>Time</dt><dd>{formatTimeRange(lm.time, lm.end_time)}</dd>{/if}
						{#if lm.location}<dt>Location</dt><dd>{lm.location}</dd>{/if}
						{#if lm.host_name}<dt>Host</dt><dd>{lm.host_name}</dd>{/if}
					</dl>
				</div>
				<div class="live-actions">
					<a class="btn primary" href="/meetings/{lm.id}">Open meeting →</a>
					{#if ci}
						<form method="post" action="/meetings/{lm.id}?/checkIn">
							<input type="hidden" name="back" value="/" />
							<button type="submit" name="status" value="present" class="btn small" class:ci-on={ci.status === 'present'}>
								{ci.status === 'present' ? 'Checked in ✓' : 'Check in'}
							</button>
						</form>
					{/if}
				</div>
			</section>
		{/each}
	</div>
{/if}

{#each extraCheckIns as c (c.id)}
	<form method="post" action="/meetings/{c.id}?/checkIn" class="card stack check-in" use:attendanceAutosave>
		<input type="hidden" name="back" value="/" />
		<div class="check-in-head"><strong>Your attendance</strong><a href="/meetings/{c.id}">{c.title}</a></div>
		<fieldset class="field"><legend class="label">Check in</legend><div class="seg full"><label><input type="radio" name="status" value="present" checked={c.status === 'present'} /><span>Here</span></label><label><input type="radio" name="status" value="late" checked={c.status === 'late'} /><span>Partial</span></label></div></fieldset>
	</form>
{/each}
{#if data.clubOverdue && data.clubOverdue.n > 0}
	{@const c = data.clubOverdue}
	<p class="callout">
		Across the club, <b>{c.n}</b> task{c.n === 1 ? ' is' : 's are'} overdue among <b>{c.people}</b> {c.people === 1 ? 'person' : 'people'}. <a href="/people">See who</a>
	</p>
{/if}

<div class="grid-2 wide-left">
	<section>
		{#if overdue.length > 0}
			<h2 class="section-title bad">Overdue <span class="count">{overdue.length}</span></h2>
			<TaskList tasks={overdue} {today} viewer={v} show={['team', 'meeting']} back="/" />
		{/if}
		<h2 class="section-title">Due in the next 7 days {#if thisWeek.length > 0}<span class="count">{thisWeek.length}</span>{/if}</h2>
		<TaskList tasks={thisWeek} {today} viewer={v} show={['team', 'meeting']} back="/" empty="Nothing due this week." />
		{#if later.length > 0}
			<h2 class="section-title">Later <span class="count">{later.length}</span></h2>
			<TaskList tasks={later} {today} viewer={v} show={['team', 'meeting']} back="/" />
		{/if}
		{#if data.shared.length > 0}
			<h2 class="section-title">Team boards <span class="count">{data.shared.length}</span></h2>
			<BoardTaskList tasks={data.shared} viewer={v} {today} back="/" />
		{/if}
		{#if data.assignedByMe.length > 0 || data.boardAssignedByMe.length > 0}
			<h2 class="section-title">Waiting on others <span class="count">{waiting}</span></h2>
			{#if data.boardAssignedByMe.length > 0}
				<ul class="tasks">
					{#if data.assignedByMe.length > 0}<TaskList tasks={data.assignedByMe} {today} viewer={v} show={['assignee', 'team', 'meeting']} back="/" groups={data.groups} bare />{/if}
					<BoardTaskList tasks={data.boardAssignedByMe} viewer={v} {today} back="/" bare />
				</ul>
			{:else}
				<TaskList tasks={data.assignedByMe} {today} viewer={v} show={['assignee', 'team', 'meeting']} back="/" groups={data.groups} />
			{/if}
		{/if}
		{#if data.recentDone.length > 0}
			<h2 class="section-title">Recently completed <span class="count">{data.recentDone.length}</span></h2>
			<TaskList tasks={data.recentDone} {today} viewer={v} show={['team', 'meeting']} back="/" />
		{/if}
	</section>
	<aside>
		<h2 class="section-title">Coming up</h2>
		<MeetingList meetings={data.upcoming} {today} updateDue={data.updateDue} />
		{#if data.recentMeetings.length > 0}
			<h2 class="section-title" style="margin-top: 22px;">Recent meetings</h2>
			<MeetingList meetings={data.recentMeetings} {today} />
		{/if}
		{#if data.announcements.length > 0}
			<div class="rail-row">
				<h2 class="section-title" style="margin: 0;">Announcements</h2>
				<a class="link-btn small" href="/announcements">All →</a>
			</div>
			<ul class="dec-mini">
				{#each data.announcements as a (a.id)}
					<li><a href="/announcements/{a.id}"><span>{a.title}</span><span class="dec-sub"><span class="hint">{a.team_name ?? 'Club'}</span>{#if a.discord_posted_at}<span class="pill done">Discord</span>{/if}</span></a></li>
				{/each}
			</ul>
		{/if}
		{#if data.activeDecisions.length > 0}
			<div class="rail-row">
				<h2 class="section-title" style="margin: 0;">Decisions <span class="count">{data.activeDecisions.length}</span></h2>
				<a class="link-btn small" href="/handbook?tab=decisions">All →</a>
			</div>
			<ul class="dec-mini">
				{#each data.activeDecisions as d (d.id)}
					<li><a href="/decisions/{d.id}"><span>{d.title}</span><span class="dec-sub"><span class="pill" class:done={d.status === 'active'} class:overdue={d.status === 'rejected'}>{statusLabel(d.status)}</span><span class="hint">{scopeLabel(d)}</span></span></a></li>
				{/each}
			</ul>
		{/if}
		<p class="hours-line" style="margin-top: 18px;">
			{#if v.available_hours == null}Weekly hours not set.{:else}Available <b>{v.available_hours} h</b>/wk.{/if}
			<button type="button" class="link-btn" aria-haspopup="dialog" aria-controls="edit-availability" use:opensDialog={'edit-availability'}>
				{v.available_hours == null ? 'Set' : 'Change'}
			</button>
		</p>
		<dialog id="edit-availability" class="members-dialog" aria-labelledby="edit-availability-title" use:backdropClose>
			<div class="members-dialog-content stack">
				<header>
					<h2 id="edit-availability-title">Weekly hours</h2>
					<form method="dialog"><button class="btn small">Close</button></form>
				</header>
				<form class="stack" method="post" action="/?/availability">
					<Field label="Hours per week"><input type="number" name="hours" min="0" max="168" step="any" value={v.available_hours ?? ''} /></Field>
					<div><button class="btn small primary">Save</button></div>
				</form>
			</div>
		</dialog>
	</aside>
</div>

<style>
	.live-hero { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px 24px; padding: 20px 24px; border-radius: 16px; border: 1px solid color-mix(in srgb, var(--accent) 55%, var(--line-strong)); background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 16%, var(--surface)), var(--surface) 65%); }
	.live-main { display: flex; flex-direction: column; gap: 6px; min-width: 0; flex: 1 1 300px; }
	.live-pill { display: inline-flex; align-items: center; gap: 7px; font: 700 0.76rem/1 var(--sans); letter-spacing: 0.06em; text-transform: uppercase; color: var(--accent); }
	.live-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 28%, transparent); }
	.live-main h2 { margin: 0; font-size: clamp(1.3rem, 2.2vw, 1.7rem); line-height: 1.2; }
	.live-main h2 a { color: var(--fg); text-decoration: none; }
	.live-main h2 a:hover { text-decoration: underline; }
	.live-dl { flex: none; margin-top: 4px; gap: 3px 12px; font-size: 13.5px; }
	.live-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
	.dec-sub { display: inline-flex; align-items: center; gap: 8px; margin-top: 3px; }
	.ci-on { border-color: var(--good); color: var(--good); }
	.rail-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 22px 0 8px; }
	.dec-mini { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
	.dec-mini a { display: grid; gap: 2px; padding: 8px 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--surface); text-decoration: none; color: var(--fg); font-size: 0.88rem; font-weight: 500; }
	.dec-mini a:hover { border-color: var(--line-strong); background: var(--raised); }
</style>
