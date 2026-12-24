<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { backdropClose, opensDialog, peopleList } from '$lib/actions.js';
	import { formatDate, formatTimestamp } from '$lib/dates';
	import { statusLabel } from '$lib/decisions';
	import { parseDocTabs } from '$lib/doc-html';
	import { isExec } from '$lib/perm';
	import type { Backlink } from '$lib/server/knowledge';
	import type { TeamPageData, TeamTab } from '$lib/server/teams';
	import type { Viewer } from '$lib/types';
	import { collapseTasks, dueParts, netIds, OUTREACH_LABEL, surveyPath } from '$lib/ui';
	import Backlinks from './Backlinks.svelte';
	import BoardTaskForm from './BoardTaskForm.svelte';
	import BoardTaskList from './BoardTaskList.svelte';
	import CommitHistory from './CommitHistory.svelte';
	import Contacts from './Contacts.svelte';
	import Field from './Field.svelte';
	import Kanban from './Kanban.svelte';
	import Markdown from './Markdown.svelte';
	import MeetingList from './MeetingList.svelte';
	import MemberSelect from './MemberSelect.svelte';
	import NewDocumentDialog from './NewDocumentDialog.svelte';
	import PageHead from './PageHead.svelte';
	import SubteamCards from './SubteamCards.svelte';
	import TaskList from './TaskList.svelte';
	import TeamLibrary from './TeamLibrary.svelte';
	import TeamStructure from './TeamStructure.svelte';

	let { data, backlinks = [] }: { data: TeamPageData & { viewer: Viewer }; backlinks?: Backlink[] } = $props();
	const v = $derived(data.viewer), team = $derived(data.team), selected = $derived(data.selected), tab = $derived(data.tab);
	const bookingFor = (name: string) => data.about?.bookings.find((b) => b.name && b.name.toLowerCase() === name.toLowerCase())?.url ?? '';
	const fallbackCalUrl = $derived(data.about?.bookings.find((b) => !b.name)?.url || (!data.about?.bookings.length && team.cal_url) || '');
	const netId = $derived(netIds(data.members));
	const onSubteam = (sid: number) => data.members.filter((m) => data.subRoster.some((r) => r.subteam_id === sid && r.member_id === m.id));
	const inSubteam = (sid: number, mid: number) => data.subRoster.some((r) => r.subteam_id === sid && r.member_id === mid);
	const openTaskCount = $derived(data.tasks.filter((t) => t.status !== 'done').length + data.legacy.filter((t) => t.status === 'open').length);
	const teamDocs = $derived(data.teamDocs ?? []);
	const fileCount = $derived(data.teamFiles.length + data.library.length + teamDocs.length);
	const canCreateDoc = $derived(!team.archived && (data.canCreate || data.manager || data.onTeam));

	const IMAGE_RE = /^image\/(jpeg|png|gif|webp|avif)$/i;
	let selectedFolder = $state(''), creatingFolder = $state(false), newFolderName = $state('');
	let uploading = $state(false), uploadProgress = $state(''), uploadError = $state(''), uploadGroup = $state('');
	let uploadDialog = $state<HTMLDialogElement | null>(null), hasSelectedImages = $state(false);
	let fileInput = $state<HTMLInputElement | null>(null), selectedPhotos = $state<string[]>([]), groupDraft = $state('');
	let renamingGroup = $state<string | null>(null), renameDraft = $state(''), addingNewPerson = $state(false), docTabId = $state('');
	const docTabs = $derived(parseDocTabs(data.about?.page?.body ?? ''));
	const activeDocTab = $derived(docTabs.find((x) => x.id === docTabId) ?? docTabs[0]);
	$effect(() => { selectedFolder = data.activeFolder ?? ''; });

	const visibleTeamFiles = $derived(selectedFolder ? data.teamFiles.filter((f) => f.folder === selectedFolder) : data.teamFiles);
	const photoFiles = $derived(visibleTeamFiles.filter((f) => IMAGE_RE.test(f.media_type)));
	const otherFiles = $derived(visibleTeamFiles.filter((f) => !IMAGE_RE.test(f.media_type)));
	const folderCount = (name: string) => data.teamFiles.filter((f) => f.folder === name).length;
	const existingPhotoGroups = $derived([...new Set(data.teamFiles.map((f) => f.photo_group).filter(Boolean))].sort((a, b) => a.localeCompare(b)));

	const groupedPhotos = $derived.by(() => {
		const map = new Map<string, typeof photoFiles>();
		for (const f of photoFiles) (map.get(f.photo_group || '') ?? map.set(f.photo_group || '', []).get(f.photo_group || '')!).push(f);
		const named = [...map.entries()].filter(([g]) => g !== '').sort((a, b) => (b[1][0]?.taken_at || b[1][0]?.updated_at || '').localeCompare(a[1][0]?.taken_at || a[1][0]?.updated_at || ''));
		return { named, ungrouped: map.get('') ?? [] };
	});

	function formatPhotoDay(takenAt: string, fallbackIso: string): string {
		const m = takenAt?.match(/^(\d{4})-(\d{2})-(\d{2})/);
		const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)) : new Date(fallbackIso);
		return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: m ? 'UTC' : data.zone }).format(d);
	}

	async function postFilesOp(fields: Record<string, string>) {
		const fd = new FormData();
		for (const [k, val] of Object.entries(fields)) fd.set(k, val);
		const res = await fetch(`${data.root}/files`, { method: 'POST', body: fd, headers: { accept: 'application/json' } });
		if (res.ok) await invalidateAll();
		return res.ok;
	}

	async function uploadFiles(e: SubmitEvent) {
		e.preventDefault();
		const list = fileInput?.files ? [...fileInput.files] : [];
		if (!list.length || uploading) return;
		uploading = true;
		uploadError = '';
		const failed: string[] = [];
		try {
			for (let i = 0; i < list.length; i++) {
				const f = list[i];
				uploadProgress = `Uploading ${i + 1} of ${list.length}: ${f.name}…`;
				if (f.size > 32 * 1024 * 1024) { failed.push(`${f.name} (over 32 MB)`); continue; }
				const fd = new FormData();
				if (selectedFolder) fd.set('folder', selectedFolder);
				if (uploadGroup.trim()) fd.set('photo_group', uploadGroup.trim());
				fd.append('files', f);
				try {
					const res = await fetch(`${data.root}/files`, { method: 'POST', body: fd, headers: { accept: 'application/json' } });
					if (!res.ok) failed.push(`${f.name} (${((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? res.status})`);
				} catch { failed.push(`${f.name} (network error)`); }
			}
			if (fileInput) fileInput.value = '';
			hasSelectedImages = false;
			uploadGroup = '';
			if (failed.length) uploadError = `Could not upload: ${failed.join(', ')}`;
			else uploadDialog?.close();
			await invalidateAll();
		} finally { uploading = false; uploadProgress = ''; }
	}

	const comingUp = $derived.by(() => {
		const week = data.upcoming.filter((m) => m.date <= data.due);
		return week.length ? week : data.upcoming.slice(0, 1);
	});

	const openTasks = $derived.by(() => {
		const tasks = data.legacy.filter((t) => t.status === 'open');
		const board = data.tasks.filter((t) => t.status === 'open' || t.status === 'in_progress');
		return dueParts(data.today, data.due).map(({ label, bad, has }) => ({
			label, bad,
			items: [
				...collapseTasks(tasks.filter((t) => has(t.due_date)), v.id).map(({ task, copies }) => ({ due: task.due_date, copies, card: null })),
				...board.filter((t) => has(t.due_date)).map((card) => ({ due: card.due_date, copies: [], card }))
			].sort((a, b) => a.due.localeCompare(b.due))
		})).filter((p) => p.items.length > 0);
	});

	const tabs = $derived<({ key: TeamTab; label: string; count?: number })[]>([
		{ key: 'docs', label: 'Overview' },
		{ key: 'tasks', label: 'Tasks', count: openTaskCount || undefined },
		{ key: 'meetings', label: 'Meetings', count: data.upcoming.length || undefined },
		{ key: 'files', label: 'Files', count: fileCount || undefined },
		{ key: 'members', label: 'People', count: data.members.length || undefined },
		...(data.contacts ? [{ key: 'contacts' as const, label: OUTREACH_LABEL, count: data.contacts.total || undefined }] : []),
		...(backlinks.length > 0 ? [{ key: 'mentions' as const, label: 'Mentions', count: backlinks.length }] : [])
	]);

	const fmtSize = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
</script>

{#snippet fileActions(f: { key: string; name: string; canRemove: boolean })}
	<div class="tp-row">
		<a class="btn small" href="/files/{encodeURIComponent(f.key)}" data-sveltekit-reload>Download</a>
		{#if f.canRemove}
			<form method="post" action="{data.root}?/removeFile" onsubmit={(e) => { if (!confirm(`Remove ${f.name}?`)) e.preventDefault(); }}>
				<input type="hidden" name="key" value={f.key} /><button class="btn small danger">Remove</button>
			</form>
		{/if}
	</div>
{/snippet}

<PageHead title={selected?.name ?? team.name} sub={team.archived || selected?.archived ? 'Archived' : undefined}>
	{#snippet actions()}
		{#if canCreateDoc}<button type="button" class="btn" aria-haspopup="dialog" aria-controls="new-team-doc" use:opensDialog={'new-team-doc'}>New document</button>{/if}
		{#if selected && data.editable}<button type="button" class="btn" aria-haspopup="dialog" aria-controls="subteam-settings-{selected.id}" use:opensDialog={`subteam-settings-${selected.id}`}>Edit</button>{/if}
		{#if data.canCreate}<button type="button" class="btn primary" aria-haspopup="dialog" aria-controls="new-team-task" use:opensDialog={'new-team-task'}>New task</button>{/if}
	{/snippet}
</PageHead>

{#if canCreateDoc}
	<NewDocumentDialog
		id="new-team-doc"
		teamId={team.id || null}
		teamName={team.name}
		kbAreas={data.kbAreas}
		showAccess={isExec(v)}
	/>
{/if}

{#if data.canCreate}
	<dialog id="new-team-task" class="members-dialog" aria-labelledby="new-team-task-title" use:backdropClose>
		<div class="members-dialog-content stack">
			<header><h2 id="new-team-task-title">{team.id ? 'New team task' : 'New All Leads task'}</h2><form method="dialog"><button class="btn small">Close</button></form></header>
			<BoardTaskForm action="{data.root}/board" due={data.due} members={data.manager ? data.members : undefined} returnToBoard returnPath={selected ? data.back : `${data.root}?tab=tasks`} subteams={data.manager ? data.subteams.filter((s) => !s.archived) : undefined} assignedPeople={data.assignedPeople} assignedSubteams={data.assignedSubteams} allowUnassigned={team.id > 0} blankHint={team.id ? 'Leave blank for a general team task.' : 'Leave blank to assign to yourself.'} />
		</div>
	</dialog>
{/if}

<div class="stack">
	{#if selected}
		{@const subList = onSubteam(selected.id)}
		<section class="stack">
			<div class="subteam-heading">
				<div><a href={data.root}>← {team.name}</a>{#if selected.description}<Markdown text={selected.description} />{/if}</div>
				<div class="members-control">
					<button type="button" class="btn small" aria-haspopup="dialog" aria-controls="subteam-{selected.id}-members" use:opensDialog={`subteam-${selected.id}-members`}>Members ({subList.length})</button>
					<dialog id="subteam-{selected.id}-members" class="members-dialog" use:backdropClose>
						<div class="members-dialog-content">
							<header><h2>{selected.name} members</h2><form method="dialog"><button class="btn small">Close</button></form></header>
							{#if subList.length}<ul class="team-members">{#each subList as m}<li><a href="/people/{m.id}">{m.name}</a>{#if m.title} <span class="muted team-title">{m.title}</span>{/if}{#if m.role === 'exec'} <span class="tag exec">Exec</span>{:else if m.is_lead} <span class="tag lead">Lead</span>{/if}</li>{/each}</ul>{:else}<p class="empty">No members yet.</p>{/if}
						</div>
					</dialog>
				</div>
			</div>
			{#if data.editable}
				<dialog id="subteam-settings-{selected.id}" class="members-dialog" aria-labelledby="subteam-settings-title-{selected.id}" use:backdropClose>
					<div class="members-dialog-content stack">
						<header><h2 id="subteam-settings-title-{selected.id}">Edit subteam</h2><form method="dialog"><button class="btn small">Close</button></form></header>
						<form method="post" action="{data.root}/subteams/{selected.id}?/save" class="stack">
							<Field label="Name"><input name="name" required maxlength={100} value={selected.name} /></Field>
							<Field label="Scope & responsibilities"><textarea name="description" maxlength={5000} rows={3} value={selected.description}></textarea></Field>
							<label class="check"><input type="checkbox" name="archived" value="1" checked={!!selected.archived} /> Archived</label>
							<fieldset>
								<legend>Members</legend>
								<div class="selection-grid" data-pick-people use:peopleList>
									{#each data.members as m}<label class="check"><input type="checkbox" name="member" value={m.id} checked={inSubteam(selected.id, m.id)} /> {m.name}{#if netId(m)}<small class="netid"> {netId(m)}</small>{/if}</label>{/each}
								</div>
							</fieldset>
							<div><button class="btn small primary">Save</button></div>
						</form>
					</div>
				</dialog>
			{/if}
		</section>
		<Kanban tasks={data.tasks} legacy={data.legacy} viewer={v} today={data.today} back={data.back} groups={data.groups} />
	{:else}
		<nav class="tp-tabs" aria-label="{team.name} sections">
			{#each tabs as t (t.key)}
				<a class="tp-tab" href="{data.root}?tab={t.key}" aria-current={tab === t.key ? 'page' : undefined}><span>{t.label}</span>{#if t.count}<span class="count">{t.count}</span>{/if}</a>
			{/each}
		</nav>

		{#if tab === 'docs'}
			{@const recentMeetings = (data.recent ?? []).slice(0, 3)}
			{@const teamGithub = data.githubItems ?? []}
			{@const hasRail = comingUp.length > 0 || recentMeetings.length > 0 || openTasks.length > 0 || data.decisions.length > 0 || teamGithub.length > 0}
			<div class:grid-2={hasRail} class:wide-left={hasRail}>
				<div class="stack">
					{#if data.about?.page?.body || (!team.archived && (data.about?.pageEditable || (data.about?.canEditWebsite && data.about?.page)))}
						{@const hasDocHeader = docTabs.length > 1 || data.resources.length > 0 || (!team.archived && (data.about?.pageEditable || (data.about?.canEditWebsite && data.about?.page)))}
						<article class="card handbook tp-doc" id="about">
							{#if hasDocHeader}
								<header class="tp-head" class:tp-doc-head={!!data.about?.page?.body}>
									{#if docTabs.length > 1}
										<nav class="seg tp-doc-tabs" aria-label="Document tabs">
											{#each docTabs as dt (dt.id)}
												<button type="button" class:on={dt.id === activeDocTab?.id} onclick={() => (docTabId = dt.id)}>{dt.title}</button>
											{/each}
										</nav>
									{:else}<span></span>{/if}
									<div class="tp-row">
										{#if data.resources.length > 0}
											<nav class="team-resource-links" aria-label="Team links">
												{#each data.resources as [label, url]}
													<a href={url} target="_blank" rel="noopener noreferrer" aria-label={label} title={label}>
														<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={label === 'Discord'
															? 'M19.7 5.3A18 18 0 0 0 15.3 4l-.5 1a16.5 16.5 0 0 0-5.6 0l-.5-1a18 18 0 0 0-4.4 1.3C1.5 9.5.8 13.6 1.2 17.6a18 18 0 0 0 5.4 2.7l1.2-1.9-1.8-.9.4-.3a12.8 12.8 0 0 0 11.2 0l.4.3-1.8.9 1.2 1.9a18 18 0 0 0 5.4-2.7c.5-4.6-.8-8.7-3.1-12.3ZM8.5 15.2c-1.1 0-2-1-2-2.2s.9-2.2 2-2.2 2 1 2 2.2-.9 2.2-2 2.2Zm7 0c-1.1 0-2-1-2-2.2s.9-2.2 2-2.2 2 1 2 2.2-.9 2.2-2 2.2Z'
															: 'M12 .8a11.2 11.2 0 0 0-3.54 21.83c.56.1.77-.24.77-.54v-2.15c-3.14.68-3.8-1.33-3.8-1.33-.51-1.3-1.25-1.65-1.25-1.65-1.02-.7.08-.69.08-.69 1.13.08 1.72 1.16 1.72 1.16 1 1.71 2.62 1.22 3.26.93.1-.72.39-1.22.7-1.5-2.51-.29-5.15-1.26-5.15-5.58 0-1.23.44-2.24 1.15-3.03-.12-.28-.5-1.43.11-2.98 0 0 .94-.3 3.08 1.16a10.7 10.7 0 0 1 5.6 0c2.14-1.46 3.08-1.16 3.08-1.16.61 1.55.23 2.7.11 2.98.71.79 1.15 1.8 1.15 3.03 0 4.33-2.65 5.29-5.17 5.57.4.35.76 1.03.76 2.08v3.16c0 .3.2.65.77.54A11.2 11.2 0 0 0 12 .8Z'} /></svg>
													</a>
												{/each}
											</nav>
										{/if}
										{#if !team.archived && (data.about?.pageEditable || (data.about?.canEditWebsite && data.about?.page))}
											<a class="btn small" href={data.about?.page ? `/handbook/${data.about.page.slug}?edit` : `${data.root}/context`}>{data.about?.page?.body || !data.about?.pageEditable ? 'Edit' : 'Add document'}</a>
										{/if}
									</div>
								</header>
							{/if}
							{#if data.about?.page?.body}
								<Markdown text={activeDocTab?.body ?? ''} />
							{/if}
						</article>
					{/if}

					{#if team.id > 0}
						<TeamStructure {team} members={data.members} subteams={data.subteams} subRoster={data.subRoster} root={data.root} />
					{/if}

					{#if teamDocs.length > 0}
						<section class="card stack">
							<header class="tp-head">
								<h2 class="section-title">Documents &amp; slides <span class="count">{teamDocs.length}</span></h2>
								{#if canCreateDoc}<button type="button" class="btn small" aria-haspopup="dialog" aria-controls="new-team-doc" use:opensDialog={'new-team-doc'}>+ New</button>{/if}
							</header>
							<ul class="tp-doc-list">
								{#each teamDocs as d (d.id)}
									<li>
										<a href="/handbook/{d.slug}">
											<span class="tp-doc-title">{d.title}</span>
											<span class="tp-doc-badges">
												{#if d.doc_kind === 'slides'}<span class="pill">{d.slide_count ? `${d.slide_count} ${d.slide_count === 1 ? 'slide' : 'slides'}` : 'Slides'}</span>{/if}
												{#if d.audience === 'execs'}<span class="pill">Execs only</span>{/if}
											</span>
										</a>
									</li>
								{/each}
							</ul>
						</section>
					{/if}

					{#if data.clubNeedsSurvey}
						<section class="card">
							<div class="tp-row">
								<a href={surveyPath} style="font-weight: 600;">{data.clubNeedsSurvey.title}</a>
								{#if data.clubNeedsSurvey.responseCount !== null}<span class="hint">{data.clubNeedsSurvey.responseCount} responses</span>{/if}
							</div>
						</section>
					{/if}

					{#if !data.about?.overviewInDocument && (data.about?.line || data.about?.goals.length || data.about?.code.length || data.about?.canEditWebsite)}
						<section class="card stack">
							<header class="tp-head">
								<h2 class="section-title">Website</h2>
								{#if data.about?.website && data.about?.k}
									<a class="link-btn small" href="https://agenticaiuw.com/teams/{data.about.k}/" target="_blank" rel="noopener noreferrer">agenticaiuw.com/teams/{data.about.k}/ ↗</a>
								{:else if !team.archived && data.about?.canEditWebsite && data.about?.page}
									<a class="btn small" href="/handbook/{data.about.page.slug}?field=team-website#team-website">Add to website</a>
								{/if}
							</header>
							{#if data.about?.line}<p style="margin:0">{data.about.line}</p>{/if}
							{#if data.about?.goals.length}<ul style="margin:0;padding-left:20px">{#each data.about.goals as goal}<li>{goal}</li>{/each}</ul>{/if}
							{#if data.about?.code.length}
								<p style="margin:0">
									{#each data.about.code as folder, i}{#if i > 0}{', '}{/if}{#if /^https?:\/\//i.test(folder)}<a href={folder} target="_blank" rel="noopener noreferrer">{folder.replace(/^https?:\/\/(?:www\.)?(?:github\.com\/)?/i, '').replace(/\/+$/, '')} ↗</a>{:else if data.about.repoHref}<a href="{data.about.repoHref}/tree/main/{folder.replace(/^\/+/, '')}" target="_blank" rel="noopener noreferrer">{folder} ↗</a>{:else}<code>{folder}</code>{/if}{/each}
								</p>
							{/if}
						</section>
					{/if}

					{#if data.about?.commits.length}
						<CommitHistory commits={data.about.commits} zone={data.zone} here={data.about.page ? `/handbook/${data.about.page.slug}` : `${data.root}?tab=docs`} currentId={data.about.page?.latestId ?? null} latestId={data.about.page?.latestId ?? null} />
					{/if}
				</div>

				{#if hasRail}
					<aside class="tp-rail">
						{#if comingUp.length > 0}<section><h2 class="section-title">Upcoming</h2><MeetingList meetings={comingUp} today={data.today} hideTeam stripTeam={team.name} /></section>{/if}
						{#if recentMeetings.length > 0}
							<section>
								<div class="tp-head"><h2 class="section-title">Recent meetings</h2><a class="link-btn small" href="{data.root}?tab=meetings">All →</a></div>
								<MeetingList meetings={recentMeetings} today={data.today} hideTeam stripTeam={team.name} />
							</section>
						{/if}
						{#each openTasks as part (part.label)}
							<section>
								<h2 class="section-title" class:bad={part.bad}>{part.label} <span class="count">{part.items.length}</span></h2>
								<ul class="tasks">
									{#each part.items as item}
										{#if item.card}<BoardTaskList bare team={false} tasks={[item.card]} viewer={v} today={data.today} back={data.back} />
										{:else}<TaskList bare tasks={item.copies} today={data.today} viewer={v} show={['assignee']} back={data.back} groups={data.groups} />{/if}
									{/each}
								</ul>
							</section>
						{/each}
						{#if data.decisions.length > 0}
							<section>
								<div class="tp-head"><h2 class="section-title">Decisions <span class="count">{data.decisions.length}</span></h2><a class="link-btn small" href={team.id ? `/handbook?tab=decisions&scope=team&team=${team.id}` : '/handbook?tab=decisions&scope=all_leads'}>All →</a></div>
								<ul class="tp-dec-list">{#each data.decisions as d (d.id)}<li><a href="/decisions/{d.id}"><span>{d.title}</span><span class="pill" class:done={d.status === 'active'} class:overdue={d.status === 'rejected'}>{statusLabel(d.status)}</span></a></li>{/each}</ul>
							</section>
						{/if}
						{#if teamGithub.length > 0}
							<section>
								<h2 class="section-title">Recent GitHub <span class="count">{teamGithub.length}</span></h2>
								<ul class="tp-dec-list">
									{#each teamGithub as g (`${g.repo}#${g.number}`)}
										<li><a href={g.html_url} target="_blank" rel="noopener noreferrer"><span>{g.title}<small class="hint" style="display:block;font-weight:400">{g.repo.split('/').pop()}#{g.number}{g.member_name ? ` · ${g.member_name}` : ''}</small></span><span class="pill" class:done={g.state === 'merged'} class:overdue={g.state === 'closed'}>{g.state === 'merged' ? 'Merged' : g.state === 'open' ? 'Open' : 'Closed'}</span></a></li>
									{/each}
								</ul>
							</section>
						{/if}
					</aside>
				{/if}
			</div>
		{:else if tab === 'tasks'}
			<Kanban tasks={data.tasks} legacy={data.legacy} viewer={v} today={data.today} back="{data.root}?tab=tasks" groups={data.groups} />
		{:else if tab === 'meetings'}
			<div class="stack">
				{#if data.manager && !team.archived}
					<div class="tp-head">
						<span></span>
						<a class="btn small" href={team.id ? `/meetings/new?team=${team.id}` : '/meetings/new?all_leads=1'}>New meeting</a>
					</div>
				{/if}
				<div class="grid-2">
					<section><h2 class="section-title">Upcoming</h2><MeetingList meetings={data.upcoming} today={data.today} hideTeam stripTeam={team.name} /></section>
					<section><h2 class="section-title">Recent</h2>{#if data.recent.length}<MeetingList meetings={data.recent} today={data.today} hideTeam stripTeam={team.name} />{:else}<p class="empty">No recent meetings.</p>{/if}</section>
				</div>
			</div>
		{:else if tab === 'files'}
			<div class="stack">
				{#if teamDocs.length > 0 || canCreateDoc}
					<section class="card stack" id="team-docs">
						<header class="tp-head">
							<h2 class="section-title">Documents &amp; slides <span class="count">{teamDocs.length}</span></h2>
							{#if canCreateDoc}
								<button type="button" class="btn small" aria-haspopup="dialog" aria-controls="new-team-doc" use:opensDialog={'new-team-doc'}>+ New</button>
							{/if}
						</header>
						{#if teamDocs.length > 0}
							<ul class="tp-doc-list">
								{#each teamDocs as d (d.id)}
									<li>
										<a href="/handbook/{d.slug}">
											<span class="tp-doc-title">{d.title}</span>
											<span class="tp-doc-badges">
												{#if d.doc_kind === 'slides'}<span class="pill">{d.slide_count ? `${d.slide_count} ${d.slide_count === 1 ? 'slide' : 'slides'}` : 'Slides'}</span>{/if}
												{#if d.audience === 'execs'}<span class="pill">Execs only</span>{/if}
											</span>
										</a>
									</li>
								{/each}
							</ul>
						{:else}
							<p class="empty">No documents or slides yet.</p>
						{/if}
					</section>
				{/if}
				{#if data.canUploadFile || data.teamFiles.length > 0 || !data.library.length}
				<section class="card stack" id="team-files">
					<header class="tp-head">
						<h2 class="section-title">{selectedFolder || 'Files'} <span class="count">{visibleTeamFiles.length}</span></h2>
						{#if data.canUploadFile}
							<div class="tp-row">
								<button type="button" class="btn small" onclick={() => (creatingFolder = !creatingFolder)}>{creatingFolder ? 'Cancel' : '+ Folder'}</button>
								<button type="button" class="btn primary small" onclick={() => ((uploadError = ''), uploadDialog?.showModal())}>Upload</button>
							</div>
						{/if}
					</header>
					{#if data.teamFolders.length > 0}
						<div class="tp-row">
							<button type="button" class="pill-btn" class:on={selectedFolder === ''} onclick={() => (selectedFolder = '')}>All ({data.teamFiles.length})</button>
							{#each data.teamFolders as folder (folder)}<button type="button" class="pill-btn" class:on={selectedFolder === folder} onclick={() => (selectedFolder = folder)}>{folder} ({folderCount(folder)})</button>{/each}
						</div>
					{/if}
					{#if creatingFolder && data.canUploadFile}
						<form class="tp-row" onsubmit={async (e) => { e.preventDefault(); const n = newFolderName.trim(); if (n && await postFilesOp({ op: 'create-folder', name: n })) ((newFolderName = ''), (creatingFolder = false), (selectedFolder = n)); }}>
							<input name="name" placeholder="Folder name" maxlength={80} required bind:value={newFolderName} />
							<button class="btn primary small">Create</button>
						</form>
					{/if}
					{#if data.canUploadFile}
						<dialog bind:this={uploadDialog} id="team-upload-dialog" class="members-dialog" aria-labelledby="team-upload-title" use:backdropClose>
							<div class="members-dialog-content stack">
								<header>
									<h2 id="team-upload-title">{selectedFolder ? `Upload to ${selectedFolder}` : 'Upload files'}</h2>
									<button type="button" class="btn small" onclick={() => uploadDialog?.close()}>Close</button>
								</header>
								<form method="post" action="{data.root}/files" enctype="multipart/form-data" class="stack" onsubmit={uploadFiles}>
									{#if selectedFolder}<input type="hidden" name="folder" value={selectedFolder} />{/if}
									<Field label="Files">
										<input
											bind:this={fileInput}
											type="file"
											name="files"
											multiple
											required
											disabled={uploading}
											onchange={() => {
												const list = fileInput?.files ? [...fileInput.files] : [];
												hasSelectedImages = list.some((f) => IMAGE_RE.test(f.type) || /\.(?:jpe?g|png|gif|webp|avif|heic|heif)$/i.test(f.name));
											}}
										/>
									</Field>
									{#if hasSelectedImages}
										<Field label="Photo group (optional)">
											<input type="text" name="photo_group" list="team-photo-groups" maxlength={100} disabled={uploading} bind:value={uploadGroup} />
										</Field>
									{/if}
									{#if uploadProgress}<p class="hint" style="margin:0">{uploadProgress}</p>{/if}
									{#if uploadError}<p class="err-text">{uploadError}</p>{/if}
									<div><button class="btn primary small" disabled={uploading}>{uploading ? 'Uploading…' : 'Upload'}</button></div>
								</form>
							</div>
						</dialog>
						<datalist id="team-photo-groups">{#each existingPhotoGroups as g (g)}<option value={g}></option>{/each}</datalist>
					{/if}
					{#if selectedPhotos.length > 0 && data.canUploadFile}
						<form class="tp-row card" onsubmit={async (e) => { e.preventDefault(); if (await postFilesOp({ op: 'group-photos', folder: selectedFolder, group: groupDraft.trim(), keys: selectedPhotos.join(',') })) ((selectedPhotos = []), (groupDraft = '')); }}>
							<strong>{selectedPhotos.length} selected</strong>
							<input type="text" list="team-photo-groups" maxlength={100} placeholder="Group name" required bind:value={groupDraft} />
							<button class="btn primary small" type="submit">Group</button>
							<button class="btn small ghost" type="button" onclick={async () => { if (await postFilesOp({ op: 'group-photos', folder: selectedFolder, group: '', keys: selectedPhotos.join(',') })) selectedPhotos = []; }}>Ungroup</button>
							<button class="btn small ghost" type="button" onclick={() => (selectedPhotos = [])}>Clear</button>
						</form>
					{/if}

					{#snippet photoCard(f: (typeof photoFiles)[number])}
						{@const isSelected = selectedPhotos.includes(f.key)}
						<figure class="tp-photo" class:on={isSelected}>
							<div style="position:relative">
								<a class="tp-thumb" href="/files/{encodeURIComponent(f.key)}?inline=1" target="_blank" rel="noopener"><img src="/files/{encodeURIComponent(f.key)}?inline=1" alt={f.name} loading="lazy" /></a>
								{#if data.canUploadFile}<label class="tp-pcheck"><input type="checkbox" checked={isSelected} onchange={() => (selectedPhotos = isSelected ? selectedPhotos.filter((k) => k !== f.key) : [...selectedPhotos, f.key])} /></label>{/if}
							</div>
							<figcaption class="tp-pmeta">
								<span class="hint">{formatPhotoDay(f.taken_at, f.updated_at)} · {fmtSize(f.size)}</span>
								<span class="tp-pname" title={f.name}>{f.name}</span>
								{@render fileActions(f)}
							</figcaption>
						</figure>
					{/snippet}

					{#each groupedPhotos.named as [groupName, items] (groupName)}
						<div class="stack" style="gap: 10px;">
							<header class="tp-head">
								{#if renamingGroup === groupName}
									<form class="tp-row" style="width:100%" onsubmit={async (e) => { e.preventDefault(); if (await postFilesOp({ op: 'rename-group', folder: selectedFolder, old_group: groupName, new_group: renameDraft.trim() })) ((renamingGroup = null), (renameDraft = '')); }}>
										<input type="text" maxlength={100} bind:value={renameDraft} placeholder="Group name" />
										<button class="btn small primary">Save</button>
										<button class="btn small ghost" type="button" onclick={() => (renamingGroup = null)}>Cancel</button>
									</form>
								{:else}
									<div><strong>{groupName}</strong> <span class="hint">· {items.length} · {formatPhotoDay(items[0].taken_at, items[0].updated_at)}</span></div>
									{#if data.canUploadFile}<button type="button" class="btn small ghost" onclick={() => ((renamingGroup = groupName), (renameDraft = groupName))}>Rename</button>{/if}
								{/if}
							</header>
							<div class="tp-pgrid">{#each items as f (f.key)}{@render photoCard(f)}{/each}</div>
						</div>
					{/each}

					{#if groupedPhotos.ungrouped.length}<div class="tp-pgrid">{#each groupedPhotos.ungrouped as f (f.key)}{@render photoCard(f)}{/each}</div>{/if}

					{#if otherFiles.length}
						<ul class="tp-flist">
							{#each otherFiles as f (f.key)}
								{@const previewable = /^(?:text\/(?:plain|markdown)|application\/pdf)/i.test(f.media_type)}
								<li class="tp-frow">
									<div style="min-width:0"><a href="/files/{encodeURIComponent(f.key)}{previewable ? '?inline=1' : ''}" target={previewable ? '_blank' : undefined} rel={previewable ? 'noopener' : undefined} data-sveltekit-reload style="font-weight:600">{f.name}</a><div class="hint">{fmtSize(f.size)}{#if !selectedFolder && f.folder} · {f.folder}{/if}{#if f.uploader} · {f.uploader}{/if} · {formatTimestamp(f.updated_at, data.zone)}</div></div>
									{@render fileActions(f)}
								</li>
							{/each}
						</ul>
					{/if}
					{#if !visibleTeamFiles.length}<p class="empty">{selectedFolder ? `No files in ${selectedFolder}.` : 'No files yet.'}</p>{/if}
				</section>
				{/if}
				<TeamLibrary items={data.library} root={data.root} subteams={data.selectedIds} filters={data.libraryFilters} />
			</div>
		{:else if tab === 'members'}
			{@const hasSubteamCol = team.kind !== 'exec' && team.id > 0 && (data.subteams.length > 0 || data.editable)}
			<div class:tp-people-grid={hasSubteamCol} class:stack={!hasSubteamCol}>
				{#if hasSubteamCol}
					<div class="stack">
						<SubteamCards root={data.root} subteams={data.subteams} members={data.members} subRoster={data.subRoster} editable={data.editable} stacked />
					</div>
				{/if}

				<div class="stack">
					<section class="card stack">
						<header class="tp-head">
							<h2 class="section-title">People <span class="count">{data.members.length}</span></h2>
							<div class="tp-row">
								{#if fallbackCalUrl}<a class="link-btn small" href={fallbackCalUrl} target="_blank" rel="noopener noreferrer">Office hours ↗</a>{/if}
								{#if data.canAddMember}<button type="button" class="link-btn small" onclick={() => (addingNewPerson = !addingNewPerson)}>{addingNewPerson ? 'Pick existing' : '+ New person'}</button>{/if}
							</div>
						</header>
						{#if data.canAddMember && (addingNewPerson || data.availablePeople.length)}
							<form method="post" action="{data.root}?/addMember" class="tp-row">
								{#if !addingNewPerson}
									<div style="flex:1 1 200px;min-width:0"><MemberSelect name="member" members={data.availablePeople} blank="Add person…" required label="Add person" /></div>
								{:else}
									<input name="name" maxlength={100} required placeholder="Full name" style="flex:1 1 140px" />
									<input type="email" name="email" maxlength={200} required placeholder="Email" style="flex:1 1 160px" />
								{/if}
								{#if isExec(v) && team.kind !== 'exec'}<label class="check"><input type="checkbox" name="lead" value="1" /> Lead</label>{/if}
								<button class="btn primary small">Add</button>
							</form>
						{/if}
						{#if data.members.length}
							<ul class="team-members">
								{#each data.members as m (m.id)}
									{@const cal = bookingFor(m.name)}
									{@const memberTitle = team.kind === 'exec' ? (m.club_title || m.title) : m.title}
									<li class="tp-head tp-person-row">
										<div class="tp-person-main">
											<div class="tp-row"><a href="/people/{m.id}" style="font-weight:500">{m.name}</a>{#if m.role === 'exec'}<span class="tag exec">Exec</span>{:else if m.is_lead}<span class="tag lead">Lead</span>{/if}</div>
											{#if memberTitle}<div class="muted small">{memberTitle}</div>{/if}
										</div>
										<div class="tp-row">
											{#if cal}<a class="link-btn small" href={cal} target="_blank" rel="noopener noreferrer">Office hours ↗</a>{/if}
											{#if m.available_hours != null}<span class="hint">{m.available_hours} h/wk</span>{/if}
										</div>
									</li>
								{/each}
							</ul>
						{:else}<p class="empty">No one here yet.</p>{/if}
					</section>

					{#if data.signups.length}
						<details class="card disclose">
							<summary>Sign-ups ({data.signups.length})</summary>
							<ul class="tp-flist">{#each data.signups as s, i (i)}<li class="tp-row"><strong>{s.name}</strong><span class="hint">{s.major} · {formatDate(s.day, data.today)}</span></li>{/each}</ul>
						</details>
					{/if}
				</div>
			</div>
		{:else if tab === 'contacts' && data.contacts}
			<Contacts data={data.contacts} root={data.root} />
		{:else if tab === 'mentions'}
			<Backlinks items={backlinks} heading="Mentioned in" />
		{/if}
	{/if}
</div>

<style>
	.tp-tabs { display: flex; flex-wrap: wrap; gap: 4px; border-bottom: 1px solid var(--line); padding-bottom: 8px; }
	.tp-tab { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 8px; text-decoration: none; color: var(--muted); font: 500 14px/1.2 var(--sans); white-space: nowrap; }
	.tp-tab:hover, .tp-tab[aria-current='page'] { color: var(--fg); background: var(--surface-2); }
	.tp-tab[aria-current='page'] { font-weight: 600; }
	.tp-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
	.tp-head .section-title { margin: 0; }
	.tp-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.tp-rail { display: flex; flex-direction: column; gap: 22px; min-width: 0; }
	.tp-rail .section-title { margin: 0 0 8px; }
	.tp-dec-list, .tp-flist { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
	.tp-dec-list a { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; padding: 7px 10px; border-radius: 8px; background: var(--surface); border: 1px solid var(--line); text-decoration: none; color: var(--fg); font-size: 0.9rem; font-weight: 500; }
	.tp-dec-list a:hover { border-color: var(--line-strong); background: var(--raised); }
	.pill-btn { padding: 5px 11px; border-radius: 999px; border: 1px solid var(--line-strong); background: var(--bg); color: var(--muted); font: 500 13px/1.2 var(--sans); cursor: pointer; }
	.pill-btn.on { color: var(--fg); background: var(--surface-3); border-color: var(--accent); }
	.tp-people-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr); gap: 20px; align-items: start; }
	.tp-person-row { align-items: center; }
	.tp-person-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
	.tp-person-main .tag { margin-left: 0; }
	@media (max-width: 900px) { .tp-people-grid { grid-template-columns: minmax(0, 1fr); } }
	.err-text { margin: 0; font-size: 0.85rem; color: var(--danger); }
	.tp-pgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(185px, 1fr)); gap: 12px; }
	.tp-photo { margin: 0; background: var(--bg); border: 1.5px solid var(--line); border-radius: 12px; overflow: hidden; display: flex; flex-direction: column; }
	.tp-photo.on { border-color: var(--accent); }
	.tp-thumb { display: block; aspect-ratio: 4/3; background: #0c0b0a; overflow: hidden; }
	.tp-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
	.tp-pcheck { position: absolute; top: 8px; left: 8px; width: 24px; height: 24px; border-radius: 7px; background: rgba(12,11,10,0.72); border: 1px solid rgba(255,255,255,0.25); display: inline-grid; place-items: center; cursor: pointer; }
	.tp-pmeta { padding: 10px; display: grid; gap: 5px; }
	.tp-pname { font-size: 0.84rem; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.tp-frow { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; }
	.tp-doc { max-width: none; }
	.tp-doc-head { margin-bottom: 10px; }
	.tp-doc-tabs { margin: 0; display: inline-flex; flex-wrap: wrap; gap: 2px; }
	.tp-doc-tabs button { border: 0; background: transparent; color: var(--muted); font: 500 0.84rem/1.2 var(--sans); padding: 5px 10px; border-radius: 7px; cursor: pointer; }
	.tp-doc-tabs button.on { background: var(--raised); color: var(--fg); font-weight: 600; }
	.tp-doc-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
	.tp-doc-list a { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; padding: 9px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); text-decoration: none; font-weight: 500; }
	.tp-doc-list a:hover { border-color: var(--line-strong); background: var(--raised); }
	.tp-doc-title { min-width: 0; overflow-wrap: anywhere; }
	.tp-doc-badges { display: inline-flex; align-items: center; gap: 6px; flex: none; }
</style>
