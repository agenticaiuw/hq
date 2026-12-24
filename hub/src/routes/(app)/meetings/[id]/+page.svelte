<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { invalidateAll, replaceState } from '$app/navigation';
	import { page } from '$app/state';
	import { allPresent, attendanceAutosave, backdropClose, opensDialog } from '$lib/actions.js';
	import AgendaDocEditor from '$lib/components/AgendaDocEditor.svelte';
	import AttendanceHistory from '$lib/components/AttendanceHistory.svelte';
	import Backlinks from '$lib/components/Backlinks.svelte';
	import BoardTaskList from '$lib/components/BoardTaskList.svelte';
	import Field from '$lib/components/Field.svelte';
	import Markdown from '$lib/components/Markdown.svelte';
	import MeetingAgenda from '$lib/components/MeetingAgenda.svelte';
	import MeetingFiles from '$lib/components/MeetingFiles.svelte';
	import SlideDeckStage from '$lib/components/slides/SlideDeckStage.svelte';
	import { formatBytes, formatDuration, meetMediaUrl, type CallPeerSummary } from '$lib/meet';
	import MemberSelect from '$lib/components/MemberSelect.svelte';
	import TaskList from '$lib/components/TaskList.svelte';
	import WhenInput from '$lib/components/WhenInput.svelte';
	import { formatDate, formatTimeRange } from '$lib/dates';
	import { decisionTargetOptions, defaultMeetingDecisionTarget, encodeDecisionTarget, formatVoteSummary, scopeLabel, statusLabel } from '$lib/decisions';
	import { attendanceLabel, meetingTeams, qualifiedMeetingTitle, STATUSES, teamNames, titleMentionsTeam } from '$lib/meetings';
	import { isExec } from '$lib/perm';
	import { netIds } from '$lib/ui';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const v = $derived(data.viewer), m = $derived(data.m), today = $derived(data.today), roster = $derived(data.roster);
	const marked = $derived(roster.filter((r) => r.status));
	const present = $derived(marked.filter((r) => r.status === 'present' || r.status === 'late').length);
	const netId = $derived(netIds(roster));
	const actionPeople = $derived.by(() => {
		const seen = new Set<number>();
		return [...roster, ...data.people].filter((p) => !seen.has(p.id) && (seen.add(p.id), true)).map((p) => ({ id: p.id, name: p.name }));
	});
	const hasAside = $derived(data.unassignedTasks.length > 0);

	const TABS = [
		['meeting', 'meeting-tab', 'meeting-main-panel', 'Meeting'],
		['slides', 'slides-tab', 'meeting-slides-panel', 'Slides'],
		['attendance', 'attendance-tab', 'meeting-attendance-panel', 'Attendance'],
		['library', 'library-tab', 'meeting-library-panel', 'Files']
	] as const;
	type View = (typeof TABS)[number][0];
	let view = $derived<View>(data.selectedView);
	let liveSlidesCount = $state(0);
	let presenting = $state(false), presentSize = $state(1.3), agendaRef = $state<MeetingAgenda | null>(null);
	let agendaMode = $state<'before' | 'during'>('before'), saveStatus = $state<'idle' | 'saving' | 'saved' | 'error'>('idle'), savedAt = $state('');
	let callCount = $state(0), copiedMeet = $state(false);
	const decisionOptions = $derived(decisionTargetOptions(data.decisionTeams, isExec(v)));
	const defaultDecisionTarget = $derived.by(() => {
		const def = defaultMeetingDecisionTarget(m);
		return encodeDecisionTarget(def.scope, def.teamId);
	});
	const scopeText = $derived(m.all_leads ? 'All Leads' : m.kind === 'event' ? 'Club event' : teamNames(m));
	const showTeamMeta = $derived(!!scopeText && !titleMentionsTeam(m.title, scopeText, !!m.all_leads));

	let summaryOpen = $state(false), summaryText = $state(''), summaryStatus = $state<'idle' | 'saving' | 'saved' | 'error'>('idle');
	let summaryTimer: ReturnType<typeof setTimeout> | null = null, hydratedId = 0;

	$effect(() => {
		if (m.id !== hydratedId) {
			hydratedId = m.id;
			const initialSummary = m.summary ?? '';
			summaryText = initialSummary;
			summaryOpen = !!initialSummary.trim();
			summaryStatus = 'idle';
			liveSlidesCount = data.slides?.length ?? data.slidesCount ?? 0;
		}
		const peers = data.callPeers ?? [];
		callCount = peers.length;
	});

	async function persistSummary(html: string) {
		summaryStatus = 'saving';
		try {
			const fd = new FormData();
			fd.set('summary', html);
			const res = await fetch(`/meetings/${m.id}/agenda`, { method: 'POST', body: fd, headers: { accept: 'application/json' } });
			summaryStatus = res.ok ? 'saved' : 'error';
		} catch { summaryStatus = 'error'; }
	}

	function handleSummaryChange(next: string, immediate = false) {
		summaryText = next;
		if (summaryTimer) clearTimeout(summaryTimer);
		if (immediate) void persistSummary(next);
		else summaryTimer = setTimeout(() => void persistSummary(next), 900);
	}

	onDestroy(() => { if (summaryTimer) clearTimeout(summaryTimer); });
	const exitPresent = () => (agendaRef?.flushBeforeExit(), (presenting = false));

	function onPresentKey(e: KeyboardEvent) {
		if (!presenting) return;
		const t = e.target as HTMLElement | null;
		const inInput = ['TEXTAREA', 'INPUT', 'SELECT'].includes(t?.tagName ?? '') || !!t?.isContentEditable || !!t?.closest('[contenteditable="true"]');
		if (inInput) return;
		if (e.key === 'Escape') {
			if (!document.querySelector('.slash-palette, .inline-composer')) exitPresent();
		} else if (e.key === '+' || e.key === '=') presentSize = Math.min(2.2, +(presentSize + 0.15).toFixed(2));
		else if (e.key === '-') presentSize = Math.max(1.0, +(presentSize - 0.15).toFixed(2));
	}

	let tabList: HTMLElement;
	function select(next: View, e?: MouseEvent) {
		if (e && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) return;
		e?.preventDefault();
		view = next;
		const url = new URL(page.url);
		next === 'meeting' ? url.searchParams.delete('view') : url.searchParams.set('view', next);
		url.hash = '';
		replaceState(url, page.state);
	}
	function key(e: KeyboardEvent, index: number) {
		const next = e.key === 'ArrowRight' ? index + 1 : e.key === 'ArrowLeft' ? index - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : null;
		if (next === null) return;
		e.preventDefault();
		const i = (next + TABS.length) % TABS.length;
		select(TABS[i][0]);
		tabList.querySelectorAll<HTMLElement>('[role="tab"]')[i]?.focus();
	}

	onMount(() => {
		const reveal = () => {
			const target = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
			const panel = target?.closest('[role="tabpanel"]');
			const tab = panel && TABS.find((t) => t[2] === panel.id);
			if (!tab || !target) return;
			view = tab[0];
			requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
		};
		reveal();
		window.addEventListener('hashchange', reveal);
		const poll = setInterval(async () => {
			if (document.hidden) return;
			try {
				const res = await fetch(`/meetings/${m.id}/call`, { headers: { accept: 'application/json' } });
				if (res.ok) {
					const body = (await res.json()) as { count: number; peers: CallPeerSummary[] };
					callCount = body.count ?? body.peers?.length ?? 0;
				}
			} catch {}
		}, 15000);
		return () => { window.removeEventListener('hashchange', reveal); clearInterval(poll); };
	});
</script>

{#snippet tabNav(extraClass = '')}
	<!-- svelte-ignore a11y_no_noninteractive_element_to_interactive_role -->
	<nav class="mt-tabs {extraClass}" role="tablist" aria-label="Meeting views" bind:this={tabList}>
		{#each TABS as [val, tabId, panel, label], i}
			<a id={tabId} role="tab" aria-controls={panel} aria-selected={view === val} tabindex={view === val ? 0 : -1} href={val === 'meeting' ? `/meetings/${m.id}` : `/meetings/${m.id}?view=${val}`} onclick={(e) => select(val, e)} onkeydown={(e) => key(e, i)}>
				{label}{#if val === 'slides' && liveSlidesCount > 0} <span class="tab-count">{liveSlidesCount}</span>{/if}
			</a>
		{/each}
	</nav>
{/snippet}

<header class="detail-head">
	<div class="detail-head-main">
		<h1>{m.title}</h1>
		{#if !data.ended || callCount > 0 || data.editable}
			<div class="actions">
				{#if !data.ended || callCount > 0}
					<a href="/meet/{m.id}" class="btn small" class:primary={data.started || callCount > 0}>
						{#if callCount > 0}<span class="call-dot" aria-hidden="true"></span>Join call ({callCount}){:else}Join call{/if}
					</a>
					<button type="button" class="btn small ghost" onclick={async () => { try { await navigator.clipboard.writeText(`${location.origin}/meet/${m.id}`); copiedMeet = true; setTimeout(() => (copiedMeet = false), 1800); } catch {} }}>
						{copiedMeet ? 'Copied' : 'Copy link'}
					</button>
				{/if}
				{#if data.editable}
					{#if m.date >= today}<form method="post" action="/meetings/{m.id}?/announce" class="inline" data-confirm="Email everyone on this meeting now?"><button class="btn small">Email everyone</button></form>{/if}
					<a class="btn small" href="/meetings/{m.id}/edit">Edit</a>
				{/if}
			</div>
		{/if}
	</div>
	<dl class="meta-list">
		<dt>Date</dt><dd>{formatDate(m.date, today)}</dd>
		{#if m.time}<dt>Time</dt><dd>{formatTimeRange(m.time, m.end_time)}</dd>{/if}
		{#if m.location}<dt>Location</dt><dd>{m.location}</dd>{/if}
		{#if m.host_id && m.host_name}<dt>Host</dt><dd><a href="/people/{m.host_id}">{m.host_name}</a></dd>{/if}
		{#if showTeamMeta}
			<dt>{m.kind === 'event' ? 'Type' : 'Team'}</dt>
			<dd>
				{#if m.all_leads}<a href="/teams/leads">All Leads</a>
				{:else if m.kind === 'event'}Club event
				{:else}{#each meetingTeams(m) as t, i}{#if i}, {/if}<a href="/teams/{t.id}">{t.name}</a>{/each}{/if}
			</dd>
		{/if}
	</dl>
</header>

{#if data.canCheckIn}
	<form method="post" action="/meetings/{m.id}?/checkIn" class="card stack check-in" use:attendanceAutosave>
		<input type="hidden" name="back" value={view === 'meeting' ? `/meetings/${m.id}` : `/meetings/${m.id}?view=${view}`} />
		<div class="check-in-head"><strong>Your attendance</strong></div>
		<fieldset class="field"><legend class="label">Check in</legend><div class="seg full"><label><input type="radio" name="status" value="present" checked={data.myStatus === 'present'} /><span>Here</span></label><label><input type="radio" name="status" value="late" checked={data.myStatus === 'late'} /><span>Partial</span></label></div></fieldset>
	</form>
{/if}

<svelte:window onkeydown={onPresentKey} />

<div data-meeting-tabs class:is-presenting={presenting}>
	{#if presenting}
		<header class="present-bar">
			<div class="present-meta">
				<strong>{qualifiedMeetingTitle(m.title, scopeText, !!m.all_leads)}</strong>
				<span class="muted">{formatDate(m.date, today)}{#if m.time}{`, ${formatTimeRange(m.time, m.end_time)}`}{/if}</span>
			</div>
			{@render tabNav('present-tabs')}
			<div class="present-controls">
				<button type="button" class="btn small ghost" onclick={() => (presentSize = Math.max(1.0, +(presentSize - 0.15).toFixed(2)))}>A−</button>
				<button type="button" class="btn small ghost" onclick={() => (presentSize = Math.min(2.2, +(presentSize + 0.15).toFixed(2)))}>A+</button>
				<button type="button" class="btn small" onclick={exitPresent}>Exit</button>
			</div>
		</header>
	{:else}
		<div class="mt-bar">
			{@render tabNav()}
			{#if view === 'meeting'}
				<div class="mt-bar-tools">
					{#if saveStatus === 'saving'}<span class="hint">Saving…</span>
					{:else if saveStatus === 'saved'}<span class="hint">Saved {savedAt}</span>
					{:else if saveStatus === 'error'}<button type="button" class="link-btn small" style="color:var(--danger)" onclick={() => agendaRef?.retrySave()}>Retry save</button>{/if}
					<div class="mt-mode" role="group" aria-label="Writing mode">
						<button type="button" class:on={agendaMode === 'before'} aria-pressed={agendaMode === 'before'} onclick={() => (agendaMode = 'before')}>Agenda</button>
						<button type="button" class:on={agendaMode === 'during'} class:notes={agendaMode === 'during'} aria-pressed={agendaMode === 'during'} onclick={() => (agendaMode = 'during')}>Notes</button>
					</div>
					<a class="btn small ghost" href="/meetings/{m.id}/agenda.pdf?download=1" download data-sveltekit-reload>Export PDF</a>
					<button type="button" class="btn small ghost" onclick={() => agendaRef?.startPresent()}>Present</button>
				</div>
			{/if}
		</div>
	{/if}

	<div class:present-stage={presenting}>
		<div id="meeting-main-panel" class="meeting-tab-panel mt-stack" role="tabpanel" aria-labelledby="meeting-tab" hidden={view !== 'meeting'}>
			{#key m.id}
				<div class:grid-2={hasAside && !presenting} class:wide-left={hasAside && !presenting}>
					<div class="stack">
						<MeetingAgenda bind:this={agendaRef} bind:presenting bind:mode={agendaMode} bind:saveStatus bind:savedAt {decisionOptions} {defaultDecisionTarget} {presentSize} {m} content={data.content} revisions={data.summary} updates={data.updates} started={data.started} ended={data.ended} zone={data.zone} viewerId={v.id} canEditUpdates={data.editable} mayWriteUpdate={data.mayUpdate} requestsUpdates={data.requestsUpdates} {roster} {actionPeople} defaultDue={data.defaultDue} liveState={data.liveState} />
					</div>
					{#if hasAside && !presenting}
						<aside class="stack">
							<h2 class="section-title" style="margin:0">Unassigned team tasks <span class="count">{data.unassignedTasks.length}</span></h2>
							<BoardTaskList tasks={data.unassignedTasks} viewer={v} {today} back="/meetings/{m.id}" team={meetingTeams(m).length > 1} />
						</aside>
					{/if}
				</div>
			{/key}

			{#if summaryOpen || summaryText.trim()}
				<section id="summary" class="card stack" style="gap: 10px;">
					<div class="mt-head">
						<h2 class="section-title" style="margin:0">Summary</h2>
						{#if summaryStatus === 'saving'}<span class="hint">Saving…</span>
						{:else if summaryStatus === 'saved'}<span class="hint">Saved</span>
						{:else if summaryStatus === 'error'}<span class="hint" style="color:var(--danger)">Save failed</span>{/if}
					</div>
					<AgendaDocEditor value={summaryText} meetingId={m.id} meetingTitle={m.title} teamId={m.team_id} canCreateAction={data.editable} {actionPeople} defaultDue={data.defaultDue} {decisionOptions} {defaultDecisionTarget} placeholder="Write meeting summary…" compact onChange={handleSummaryChange} onSaveNow={() => void persistSummary(summaryText)} onActionCreated={() => invalidateAll().catch(() => {})} />
				</section>
			{:else if !presenting}
				<div><button type="button" class="btn small ghost" onclick={() => (summaryOpen = true)}>+ Add summary</button></div>
			{/if}

			{#if data.actions.length > 0 || data.editable}
				<section id="actions" class="stack" style="gap: 10px;">
					<h2 class="section-title" style="margin:0">Action items {#if data.actions.length}<span class="count">{data.actions.length}</span>{/if}</h2>
					{#if data.actions.length > 0}<TaskList tasks={data.actions} {today} viewer={v} show={['assignee', 'team']} back="/meetings/{m.id}#actions" />{/if}
					{#if data.editable && actionPeople.length > 0}
						<form method="post" action="/meetings/{m.id}/actions" class="mt-action-row">
							<input type="text" name="title" maxlength="200" required placeholder="Add task…" />
							<div class="mt-who"><MemberSelect name="assignee" members={actionPeople} blank="Assign to…" required /></div>
							<div class="mt-due"><WhenInput kind="date" name="due" value={data.defaultDue} required label="Due date" /></div>
							<button type="submit" class="btn small primary">Assign</button>
						</form>
					{/if}
				</section>
			{/if}

			{#if !presenting}
				{#if data.ratifiedDecisions.length > 0}
					<section class="stack" style="gap: 8px;">
						<div class="mt-head">
							<h2 class="section-title" style="margin:0">Decisions <span class="count">{data.ratifiedDecisions.length}</span></h2>
							<a class="link-btn small" href="/handbook?tab=decisions">All →</a>
						</div>
						<ul class="mt-dlist">
							{#each data.ratifiedDecisions as d (d.id)}
								<li>
									<a href="/decisions/{d.id}">
										<span class="pill" class:done={d.status === 'active'} class:overdue={d.status === 'rejected'}>{statusLabel(d.status)}</span>
										<strong>{d.title}</strong>
										<span class="hint">{scopeLabel(d)}{d.vote_summary ? ` · ${formatVoteSummary(d.vote_summary)}` : ''}</span>
									</a>
								</li>
							{/each}
						</ul>
					</section>
				{/if}

				<Backlinks items={data.backlinks} />

				{#if data.pastSeries.length > 0}
					<section class="stack">
						<h2 class="section-title">Past agendas &amp; summaries</h2>
						{#each data.pastSeries as pm (pm.id)}
							<details class="card disclose">
								<summary>{formatDate(pm.date, today)} · {pm.title}</summary>
								<div class="stack">
									{#if pm.agenda}<Markdown text={pm.agenda} />{/if}
									{#if pm.notes}<Markdown text={pm.notes} />{/if}
									<div><a class="link-btn small" href="/meetings/{pm.id}">Open →</a></div>
								</div>
							</details>
						{/each}
					</section>
				{/if}
			{/if}
		</div>

		<div id="meeting-slides-panel" class="meeting-tab-panel" role="tabpanel" aria-labelledby="slides-tab" hidden={view !== 'slides'}>
			{#key m.id}
				<SlideDeckStage
					deckKey="meeting:{m.id}"
					title={m.title}
					initialSlides={data.slides ?? []}
					canManage={data.canManageSlides}
					canAdd={data.canAddSlides}
					slidesApiUrl="/meet/{m.id}/slides"
					mediaApiUrl="/meet/{m.id}/media"
					resolveMediaUrl={(key) => meetMediaUrl(m.id, key)}
					pdfUrl="/meetings/{m.id}/slides.pdf?download=1"
					onSlidesChanged={(next) => (liveSlidesCount = next.length)}
				/>
			{/key}
		</div>

		<div id="meeting-attendance-panel" class="meeting-tab-panel" role="tabpanel" aria-labelledby="attendance-tab" hidden={view !== 'attendance'}>
			<h2 class="section-title attendance-heading">
				Attendance <span class="muted">{marked.length ? `${present}/${marked.length} present` : ''}</span>
				{#if data.canTakeAttendance && roster.length > 0}<button type="button" class="link-btn" form="meeting-attendance" use:allPresent>Mark everyone present</button>{/if}
			</h2>
			{#if data.canTakeAttendance}
				<form id="meeting-attendance" method="post" action="/meetings/{m.id}?/attendance" class="card attendance" use:attendanceAutosave>
					{#if roster.length}
						{#each roster as r (r.id)}
							<div class="att-row" role="radiogroup" aria-label={r.name}>
								<span>{r.name}{#if netId(r)}<small class="netid"> {netId(r)}</small>{/if}</span>
								<div class="seg">
									{#each STATUSES as [value, label]}<label><input type="radio" name="att_{r.id}" {value} checked={r.status === value} /><span>{label}</span></label>{/each}
								</div>
							</div>
						{/each}
					{:else}<p class="empty">No one on this team yet.</p>{/if}
					<p class="hint" data-attendance-status role="status" aria-live="polite"></p>
					<noscript><button class="btn primary">Save</button></noscript>
				</form>
			{:else if marked.length}
				<ul class="att-list">
					{#each marked as r (r.id)}<li><a href="/people/{r.id}">{r.name}</a><span class="pill att-{r.status}">{attendanceLabel(r.status!, r.self_report)}</span></li>{/each}
				</ul>
			{:else}<p class="empty">Attendance not taken.</p>{/if}
			{#if data.canTakeAttendance}
				<div class="attendance-add">
					<button type="button" class="icon-btn agenda-add-button" aria-label="Add someone" aria-haspopup="dialog" aria-controls="attendance-add-dialog" use:opensDialog={'attendance-add-dialog'}>+</button>
				</div>
				<dialog id="attendance-add-dialog" class="members-dialog" aria-labelledby="attendance-add-title" use:backdropClose>
					<div class="members-dialog-content stack">
						<header><h2 id="attendance-add-title">Add someone</h2><form method="dialog"><button class="icon-btn" aria-label="Close">×</button></form></header>
						{#if data.others.length}
							<form method="post" action="/meetings/{m.id}?/attendance" class="stack">
								<Field label="Person"><MemberSelect name="add" members={data.others} blank="Choose a person" required /></Field>
								<div><button class="btn primary">Add</button></div>
							</form>
						{:else}<p class="hint">Everyone is already listed.</p>{/if}
					</div>
				</dialog>
			{/if}
			<AttendanceHistory {roster} {...data.attendance} />
		</div>

		<div id="meeting-library-panel" class="meeting-tab-panel stack" role="tabpanel" aria-labelledby="library-tab" hidden={view !== 'library'}>
			{#if data.recordings?.length}
				<section class="card stack" style="gap: 12px;">
					<div class="mt-head">
						<h2 class="section-title" style="margin:0">Recordings <span class="count">{data.recordings.length}</span></h2>
						<a class="btn small ghost" href="/meet/{m.id}">Open Meet →</a>
					</div>
					{#each data.recordings as sess (sess.id)}
						<div class="rec-session">
							<div class="mt-head">
								<strong>{sess.title}</strong>
								<div class="row" style="gap: 8px;">
									<span class="hint" style="margin:0">{formatDuration(sess.duration_sec)} · {sess.tracks.length} tracks</span>
									<a class="btn small ghost" href="/meet/{m.id}/recordings/{sess.id}/manifest?download=1">Manifest JSON</a>
								</div>
							</div>
							<ul class="att-list">
								{#each sess.tracks as t (t.id)}
									<li class="library-file">
										<div class="library-file-info">
											<a href="/meet/{m.id}/recordings/tracks/{t.id}?download=1">{t.label} ({t.kind})</a>
											<span class="hint">{formatBytes(t.size)} · {t.status}</span>
										</div>
										{#if t.status === 'ready'}
											{#if t.media_type.startsWith('audio/')}
												<audio controls preload="none" src="/meet/{m.id}/recordings/tracks/{t.id}"></audio>
											{:else}
												<!-- svelte-ignore a11y_media_has_caption -->
												<video controls preload="none" style="max-width:260px;border-radius:8px;" src="/meet/{m.id}/recordings/tracks/{t.id}"></video>
											{/if}
										{/if}
									</li>
								{/each}
							</ul>
						</div>
					{/each}
				</section>
			{/if}
			<MeetingFiles {m} viewer={v} content={data.content} zone={data.zone} />
		</div>
	</div>
</div>

<style>
	.is-presenting { position: fixed; inset: 0; z-index: 200; background: var(--bg); display: flex; flex-direction: column; overflow-y: auto; }
	.present-bar { position: sticky; top: 0; z-index: 20; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 10px 24px; background: color-mix(in srgb, var(--surface) 94%, var(--bg)); border-bottom: 1px solid var(--line); backdrop-filter: blur(12px); }
	.present-meta, .present-controls { display: inline-flex; align-items: center; gap: 6px 10px; flex-wrap: wrap; }
	.present-tabs { display: inline-flex; gap: 4px; }
	.mt-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding-bottom: 10px; margin-bottom: 18px; border-bottom: 1px solid var(--line); }
	.mt-tabs { display: inline-flex; flex-wrap: wrap; gap: 4px; }
	.mt-tabs a { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 8px; text-decoration: none; color: var(--muted); font: 500 14px/1.2 var(--sans); }
	.mt-tabs .tab-count { font-size: 11.5px; color: var(--muted); background: var(--surface-3); padding: 1px 6px; border-radius: 999px; font-weight: 600; }
	.mt-tabs a:hover, .mt-tabs a[aria-selected='true'] { color: var(--fg); background: var(--surface-2); }
	.mt-tabs a[aria-selected='true'] { font-weight: 600; }
	.mt-bar-tools { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	.mt-mode { display: inline-flex; gap: 2px; }
	.mt-mode button { border: 0; background: transparent; color: var(--muted); font: 500 0.8rem/1.2 var(--sans); padding: 5px 10px; border-radius: 7px; cursor: pointer; }
	.mt-mode button:hover { color: var(--fg); }
	.mt-mode button.on { background: var(--surface-2); color: var(--fg); font-weight: 600; }
	.mt-mode button.notes { background: color-mix(in srgb, var(--blue) 18%, transparent); color: var(--blue); }
	.present-stage { width: min(1060px, 100%); margin: 0 auto; padding: 26px 28px 180px; }
	.mt-stack { display: flex; flex-direction: column; gap: 18px; }
	.mt-stack[hidden] { display: none; }
	.mt-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
	.mt-action-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.mt-action-row > input[type='text'] { flex: 1 1 220px; min-width: 0; }
	.mt-who { flex: 0 1 210px; min-width: 160px; }
	.mt-due { flex: 0 0 130px; }
	.call-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--good); box-shadow: 0 0 0 3px rgba(74, 222, 128, 0.25); }
	.mt-dlist { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
	.mt-dlist a { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 8px 11px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--fg); text-decoration: none; font-size: 0.9rem; }
	.mt-dlist a:hover { border-color: var(--line-strong); background: var(--raised); }
</style>
