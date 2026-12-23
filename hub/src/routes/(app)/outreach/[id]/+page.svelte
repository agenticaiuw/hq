<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import type { Snippet } from 'svelte';
	import Backlinks from '$lib/components/Backlinks.svelte';
	import Markdown from '$lib/components/Markdown.svelte';
	import Fields from '$lib/components/OutreachFields.svelte';
	import WhenInput from '$lib/components/WhenInput.svelte';
	import { formatTimestamp } from '$lib/dates';
	import { OUTREACH_LABEL, outreachStatusTone } from '$lib/ui';
	import type { HubLinkItem } from '../../hub-links/+server';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const r = $derived(data.row);
	const allNames = $derived(
		[r.organization ? r.name : '', ...data.people.map((p) => p.name)].filter(
			(n, i, a) => !!n && a.findIndex((x) => x.toLowerCase() === n.toLowerCase()) === i
		)
	);
	const scopeText = $derived(r.scope === 'UW' ? 'Internal (UW)' : r.scope);

	let editing = $state(false);
	let saving = $state(false);
	$effect(() => {
		if (page.url.searchParams.get('edit') === '1') editing = true;
	});

	const fmtSize = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);
	const fmtDate = (ymd: string) =>
		/^\d{4}-\d{2}-\d{2}$/.test(ymd) ? new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(`${ymd}T12:00:00Z`)) : '';

	let pickerKind = $state<'email' | 'file' | null>(null);
	let pickerQuery = $state('');
	let pickerItems = $state<HubLinkItem[]>([]);
	let pickerLoading = $state(false);
	let pickerSelected = $state<Record<string, string>>({});
	let pickerLastIdx = $state<number | null>(null);
	let linking = $state(false);
	let pickerTimer: ReturnType<typeof setTimeout> | null = null;
	let uploadInput = $state<HTMLInputElement | null>(null);
	let uploading = $state(false);
	let uploadError = $state('');

	let adding = $state<'person' | 'request' | 'meeting' | null>(null);
	let editSub = $state<{ kind: 'person' | 'request' | 'meeting'; id: number } | null>(null);
	let busySub = $state(false);
	let showHistory = $state(false);

	const todayIso = $derived(new Date().toLocaleDateString('en-CA', { timeZone: data.zone || 'America/Chicago' }));
	const contactEmails = $derived((r.email ?? '').split(/[,\n;]+/).map((s) => s.trim()).filter(Boolean));
	const hasLegacyPrimary = $derived(!!(r.organization && r.name && !data.people.some((p) => p.name.toLowerCase() === r.name.toLowerCase())));
	const peopleCount = $derived(data.people.length + (hasLegacyPrimary ? 1 : 0));
	const show = $derived({
		person: peopleCount > 0 || adding === 'person',
		request: data.requests.length > 0 || adding === 'request',
		meeting: data.meetings.length > 0 || adding === 'meeting',
		email: data.linkedEmails.length > 0 || pickerKind === 'email',
		file: data.linkedFiles.length > 0 || pickerKind === 'file' || uploading || !!uploadError
	});

	const linkedEmailIds = $derived(new Set(data.linkedEmails.map((e) => String(e.id))));
	const linkedFileKeys = $derived(new Set(data.linkedFiles.map((f) => f.key)));
	const isLinked = (item: HubLinkItem) => (pickerKind === 'email' ? linkedEmailIds.has(item.id) : linkedFileKeys.has(item.id));
	const selectedCount = $derived(Object.keys(pickerSelected).length);
	const selectableVisible = $derived(pickerItems.filter((item) => !isLinked(item)));
	const allVisibleSelected = $derived(selectableVisible.length > 0 && selectableVisible.every((i) => i.id in pickerSelected));
	const closeSub = () => ((adding = null), (editSub = null));

	async function fetchPicker(kind: 'email' | 'file', q: string) {
		pickerLoading = true;
		try {
			const res = await fetch(`/hub-links?kind=${kind}&q=${encodeURIComponent(q)}`, { headers: { accept: 'application/json' } });
			if (res.ok) {
				pickerItems = ((await res.json()) as { items?: HubLinkItem[] }).items ?? [];
				pickerLastIdx = null;
			}
		} finally {
			pickerLoading = false;
		}
	}

	function openPicker(kind: 'email' | 'file') {
		pickerKind = pickerKind === kind ? null : kind;
		pickerQuery = '';
		pickerSelected = {};
		pickerLastIdx = null;
		if (pickerKind) void fetchPicker(pickerKind, '');
	}

	$effect(() => {
		if (!pickerKind) return;
		const k = pickerKind, q = pickerQuery.trim();
		if (pickerTimer) clearTimeout(pickerTimer);
		pickerTimer = setTimeout(() => void fetchPicker(k, q), 100);
	});

	function togglePickerItem(item: HubLinkItem, idx: number, shiftKey = false) {
		if (isLinked(item)) return;
		const next = { ...pickerSelected };
		const checking = !(item.id in next);
		const [lo, hi] = shiftKey && pickerLastIdx !== null ? [Math.min(idx, pickerLastIdx), Math.max(idx, pickerLastIdx)] : [idx, idx];
		for (let i = lo; i <= hi; i++) {
			const it = pickerItems[i];
			if (it && !isLinked(it)) checking ? (next[it.id] = it.title) : delete next[it.id];
		}
		pickerSelected = next;
		pickerLastIdx = idx;
	}

	async function linkSelected() {
		if (!pickerKind || !selectedCount || linking) return;
		linking = true;
		try {
			const fd = new FormData();
			fd.set('kind', pickerKind);
			fd.set('items', JSON.stringify(Object.entries(pickerSelected).map(([ref_id, label]) => ({ ref_id, label }))));
			await fetch('?/link', { method: 'POST', body: fd, headers: { accept: 'application/json' } });
			pickerKind = null;
			pickerQuery = '';
			pickerSelected = {};
			await invalidateAll();
		} finally {
			linking = false;
		}
	}

	async function uploadAndLink(files: FileList | null) {
		if (!files?.length || uploading) return;
		uploading = true;
		uploadError = '';
		try {
			const fd = new FormData();
			for (const f of Array.from(files)) fd.append('files', f);
			const res = await fetch('/files/upload', { method: 'POST', body: fd });
			if (!res.ok) return void (uploadError = `Upload failed (${res.status}).`);
			const body = (await res.json()) as { files?: { key: string; name: string }[] };
			for (const f of body.files ?? []) {
				const lfd = new FormData();
				lfd.set('kind', 'file');
				lfd.set('ref_id', f.key);
				lfd.set('label', f.name);
				await fetch('?/link', { method: 'POST', body: lfd, headers: { accept: 'application/json' } });
			}
			await invalidateAll();
		} catch {
			uploadError = 'Could not upload file.';
		} finally {
			uploading = false;
			if (uploadInput) uploadInput.value = '';
		}
	}

	const subEnhance = () => () => {
		busySub = true;
		return async ({ update }: { update: () => Promise<void> }) => {
			busySub = false;
			closeSub();
			await update();
		};
	};
</script>

<input bind:this={uploadInput} type="file" multiple hidden onchange={(e) => uploadAndLink(e.currentTarget.files)} />

{#snippet subForm(action: string, idName: string, idVal: number | undefined, fields: Snippet<[any]>, item?: any)}
	<form method="post" {action} class="{idVal ? '' : 'o-box '}stack" use:enhance={subEnhance()}>
		{#if idVal}<input type="hidden" name={idName} value={idVal} />{/if}
		{@render fields(item)}
		<div class="row">
			<button class="btn small primary" disabled={busySub}>{busySub ? 'Saving…' : 'Save'}</button>
			<button type="button" class="btn small ghost" onclick={closeSub}>Cancel</button>
		</div>
	</form>
{/snippet}

{#snippet rowActions(kind: 'person' | 'request' | 'meeting', itemId: number, delAction: string, idName: string)}
	<div class="row">
		<button type="button" class="link-btn small muted" onclick={() => ((editSub = { kind, id: itemId }), (adding = null))}>Edit</button>
		<form method="post" action={delAction} use:enhance><input type="hidden" name={idName} value={itemId} /><button class="link-btn small muted">Delete</button></form>
	</div>
{/snippet}

{#snippet personFields(p?: (typeof data.people)[number])}
	<div class="field-pair">
		<label class="o-field"><span>Name</span><input type="text" name="name" maxlength={200} value={p?.name ?? ''} required /></label>
		<label class="o-field"><span>Role</span><input type="text" name="role" maxlength={160} value={p?.role ?? ''} /></label>
	</div>
	<label class="o-field"><span>Email</span><input type="email" name="email" maxlength={200} value={p?.email ?? ''} /></label>
	<label class="o-field"><span>Notes</span><textarea name="notes" rows={2} maxlength={2000} value={p?.notes ?? ''}></textarea></label>
{/snippet}

{#snippet requestFields(req?: (typeof data.requests)[number])}
	<label class="o-field"><span>Grant / request name</span><input type="text" name="title" maxlength={200} value={req?.title ?? ''} required /></label>
	<div class="field-pair">
		<label class="o-field"><span>Status</span><input type="text" name="status" list="req-statuses" maxlength={80} value={req?.status ?? ''} /></label>
		<label class="o-field"><span>Amount / value</span><input type="text" name="amount" maxlength={120} value={req?.amount ?? ''} /></label>
	</div>
	<label class="o-field"><span>Notes</span><textarea name="notes" rows={2} maxlength={2000} value={req?.notes ?? ''}></textarea></label>
{/snippet}

{#snippet meetingFields(m?: (typeof data.meetings)[number])}
	<div class="field-pair">
		<label class="o-field"><span>Date</span><WhenInput kind="date" name="meeting_date" value={m?.meeting_date ?? todayIso} required /></label>
		<label class="o-field"><span>Location</span><input type="text" name="location" maxlength={200} value={m?.location ?? ''} /></label>
	</div>
	<label class="o-field"><span>Attendees</span><input type="text" name="attendees" maxlength={400} value={m?.attendees ?? ''} /></label>
	<label class="o-field"><span>Notes &amp; takeaways</span><textarea name="summary" rows={3} maxlength={5000} value={m?.summary ?? ''}></textarea></label>
{/snippet}

{#snippet linkPicker(kind: 'email' | 'file')}
	<div class="o-box stack">
		<input type="search" bind:value={pickerQuery} placeholder="Search {kind}s…" aria-label="Search {kind}s" />
		{#if pickerLoading}
			<p class="muted small" style="margin:0;">Searching…</p>
		{:else if !pickerItems.length}
			<p class="muted small" style="margin:0;">No matches.</p>
		{:else}
			<div class="o-head">
				<button type="button" class="link-btn small" disabled={!selectableVisible.length} onclick={() => {
					const next = { ...pickerSelected };
					if (allVisibleSelected) selectableVisible.forEach((i) => delete next[i.id]);
					else selectableVisible.forEach((i) => (next[i.id] = i.title));
					pickerSelected = next;
				}}>{allVisibleSelected ? 'Deselect visible' : `Select all (${selectableVisible.length})`}</button>
				<div class="row">
					{#if selectedCount}<button type="button" class="link-btn small muted" onclick={() => (pickerSelected = {})}>Clear</button>{/if}
					<button type="button" class="btn small primary" disabled={!selectedCount || linking} onclick={linkSelected}>
						{linking ? 'Linking…' : selectedCount ? `Link (${selectedCount})` : 'Select items'}
					</button>
				</div>
			</div>
			<ul class="o-list">
				{#each pickerItems as item, idx (item.id)}
					{@const linked = isLinked(item)}
					{@const checked = item.id in pickerSelected}
					<li>
						<button type="button" class="o-pick" class:selected={checked} class:linked disabled={linked} onclick={(e) => togglePickerItem(item, idx, e.shiftKey)}>
							<input type="checkbox" {checked} disabled={linked} tabindex={-1} aria-hidden="true" />
							<span class="o-main"><strong>{item.title}</strong><span class="muted small">{item.subtitle}</span></span>
							{#if linked}<span class="tag small">Linked</span>{/if}
						</button>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
{/snippet}

<header class="detail-head">
	<div class="detail-head-main">
		<div>
			<p class="eyebrow"><a href="/outreach" style="color:inherit;text-decoration:none;">{OUTREACH_LABEL}</a></p>
			<h1>{r.organization || r.name}</h1>
		</div>
		<div class="actions">
			<form method="post" action="?/togglePriority" use:enhance style="display:contents;">
				<input type="hidden" name="priority" value={data.inPriority ? 'Archive' : 'Focus'} />
				<button class="btn small {data.inPriority ? 'ghost' : ''}">{data.inPriority ? 'In priority' : '+ Priority'}</button>
			</form>
			<button type="button" class="btn small {editing ? 'ghost' : 'primary'}" onclick={() => (editing = !editing)}>{editing ? 'Cancel' : 'Edit'}</button>
		</div>
	</div>
	{#if scopeText || r.kind || allNames.length}
		<dl class="meta-list">
			{#if scopeText}<dt>Scope</dt><dd>{scopeText}</dd>{/if}
			{#if r.kind}<dt>Type</dt><dd>{r.kind}</dd>{/if}
			{#if allNames.length}<dt>{allNames.length === 1 ? 'Contact' : 'Contacts'}</dt><dd>{allNames.join(', ')}</dd>{/if}
		</dl>
	{/if}
</header>

<div class="o-wrap stack">
	{#if editing}
		<div class="card stack">
			<form method="post" action="?/save" class="stack" use:enhance={() => {
				saving = true;
				return async ({ result, update }) => {
					saving = false;
					await update();
					if (result.type === 'success' || (result.type === 'redirect' && !result.location.includes('edit=1'))) editing = false;
				};
			}}>
				<Fields options={data.options} row={r} />
				<div class="row">
					<button class="btn primary" disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
					<button type="button" class="btn ghost" disabled={saving} onclick={() => (editing = false)}>Cancel</button>
				</div>
			</form>
			<div style="display:flex;justify-content:flex-end;padding-top:8px;border-top:1px solid var(--line);">
				<form method="post" action="?/delete" class="inline" data-confirm="Delete this {OUTREACH_LABEL} entry?"><button class="link-btn small muted">Delete entry</button></form>
			</div>
		</div>
	{:else if r.amount || contactEmails.length || data.href || r.outcome || r.notes}
		<section class="card stack">
			{#if r.amount || contactEmails.length || data.href}
				<div class="o-meta">
					{#if r.amount}<span class="tag amount-tag">{r.amount}</span>{/if}
					{#each contactEmails as addr (addr)}<a class="o-link" href="mailto:{addr}">{addr}</a>{/each}
					{#if data.href}<a class="o-link" href={data.href} target="_blank" rel="noopener noreferrer">{data.href} ↗</a>{/if}
				</div>
			{/if}
			{#if r.outcome || r.notes}
				<div class="o-prose"><Markdown text={[r.outcome?.trim(), r.notes?.trim()].filter(Boolean).join('\n\n')} /></div>
			{/if}
		</section>
	{/if}

	{#if show.person}
		<section class="card stack">
			<header class="o-head">
				<h2 class="section-title" style="margin:0;">People <span class="count">{peopleCount}</span></h2>
				<button type="button" class="btn small" onclick={() => ((adding = adding === 'person' ? null : 'person'), (editSub = null))}>{adding === 'person' ? 'Close' : '+ Add person'}</button>
			</header>
			{#if adding === 'person'}{@render subForm('?/savePerson', 'person_id', undefined, personFields)}{/if}
			<ul class="o-cards">
				{#if hasLegacyPrimary}
					<li class="o-item"><div class="o-head">
						<div class="o-meta"><strong>{r.name}</strong>{#each contactEmails as addr (addr)}<a class="o-link" href="mailto:{addr}">{addr}</a>{/each}</div>
						<button type="button" class="link-btn small muted" onclick={() => (editing = true)}>Edit</button>
					</div></li>
				{/if}
				{#each data.people as p (p.id)}
					<li class="o-item stack">
						{#if editSub?.kind === 'person' && editSub.id === p.id}
							{@render subForm('?/savePerson', 'person_id', p.id, personFields, p)}
						{:else}
							<div class="o-head">
								<div class="o-meta">
									<strong>{p.name || p.email}</strong>
									{#if p.role}<span class="tag">{p.role}</span>{/if}
									{#if p.email}<a class="o-link" href="mailto:{p.email}">{p.email}</a>{/if}
								</div>
								{@render rowActions('person', p.id, '?/deletePerson', 'person_id')}
							</div>
							{#if p.notes}<div class="o-prose"><Markdown text={p.notes} /></div>{/if}
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	{#if show.request}
		<section class="card stack">
			<header class="o-head">
				<h2 class="section-title" style="margin:0;">Grants &amp; requests <span class="count">{data.requests.length}</span></h2>
				<button type="button" class="btn small" onclick={() => ((adding = adding === 'request' ? null : 'request'), (editSub = null))}>{adding === 'request' ? 'Close' : '+ Add request'}</button>
			</header>
			{#if adding === 'request'}{@render subForm('?/saveRequest', 'request_id', undefined, requestFields)}{/if}
			{#if data.requests.length}
				<ul class="o-cards">
					{#each data.requests as req (req.id)}
						<li class="o-item stack">
							{#if editSub?.kind === 'request' && editSub.id === req.id}
								{@render subForm('?/saveRequest', 'request_id', req.id, requestFields, req)}
							{:else}
								<div class="o-head">
									<div class="o-meta">
										<strong>{req.title || 'Funding request'}</strong>
										{#if req.status}<span class="pill st-{outreachStatusTone(req.status)}">{req.status}</span>{/if}
										{#if req.amount}<span class="tag amount-tag">{req.amount}</span>{/if}
									</div>
									{@render rowActions('request', req.id, '?/deleteRequest', 'request_id')}
								</div>
								{#if req.notes}<div class="o-prose"><Markdown text={req.notes} /></div>{/if}
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
			<datalist id="req-statuses">{#each ['Approved', 'Denied', 'Applied', 'In progress', 'Waiting'] as s}<option value={s}></option>{/each}</datalist>
		</section>
	{/if}

	{#if show.meeting}
		<section class="card stack">
			<header class="o-head">
				<h2 class="section-title" style="margin:0;">Meetings <span class="count">{data.meetings.length}</span></h2>
				<button type="button" class="btn small" onclick={() => ((adding = adding === 'meeting' ? null : 'meeting'), (editSub = null))}>{adding === 'meeting' ? 'Close' : '+ Log meeting'}</button>
			</header>
			{#if adding === 'meeting'}{@render subForm('?/saveMeeting', 'meeting_id', undefined, meetingFields)}{/if}
			{#if data.meetings.length}
				<ul class="o-cards">
					{#each data.meetings as m (m.id)}
						<li class="o-item stack">
							{#if editSub?.kind === 'meeting' && editSub.id === m.id}
								{@render subForm('?/saveMeeting', 'meeting_id', m.id, meetingFields, m)}
							{:else}
								<div class="o-head">
									<div class="o-meta">
										{#if m.meeting_date}<strong>{fmtDate(m.meeting_date) || m.meeting_date}</strong>{/if}
										{#if m.location}<span class="tag">{m.location}</span>{/if}
										{#if m.attendees}<span class="muted small">{m.attendees}</span>{/if}
									</div>
									{@render rowActions('meeting', m.id, '?/deleteMeeting', 'meeting_id')}
								</div>
								{#if m.summary}<div class="o-prose"><Markdown text={m.summary} /></div>{/if}
							{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	{/if}

	{#if show.email}
		<section class="card stack">
			<header class="o-head">
				<h2 class="section-title" style="margin:0;">Linked emails <span class="count">{data.linkedEmails.length}</span></h2>
				<button type="button" class="btn small" onclick={() => openPicker('email')}>{pickerKind === 'email' ? 'Close' : '+ Link emails'}</button>
			</header>
			{#if pickerKind === 'email'}{@render linkPicker('email')}{/if}
			{#if data.linkedEmails.length}
				<ul class="o-list">
					{#each data.linkedEmails as email (email.id)}
						<li class="o-row">
							<a href="/email/{email.id}" target="_blank" rel="noopener noreferrer" class="o-main">
								<strong>{email.subject || '(no subject)'}</strong>
								<span class="muted small">{[email.sender, email.first_on ? `Started ${fmtDate(email.first_on)}` : email.last_at ? formatTimestamp(email.last_at, data.zone) : ''].filter(Boolean).join(' · ')}</span>
							</a>
							{#if email.link_id}<form method="post" action="?/unlink" use:enhance><input type="hidden" name="link_id" value={email.link_id} /><button class="link-btn small muted">Remove</button></form>{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	{/if}

	{#if show.file}
		<section class="card stack">
			<header class="o-head">
				<h2 class="section-title" style="margin:0;">Files <span class="count">{data.linkedFiles.length}</span></h2>
				<div class="row">
					<button type="button" class="btn small primary" disabled={uploading} onclick={() => uploadInput?.click()}>{uploading ? 'Uploading…' : '+ Upload'}</button>
					<button type="button" class="btn small" onclick={() => openPicker('file')}>{pickerKind === 'file' ? 'Close' : '+ Link files'}</button>
				</div>
			</header>
			{#if uploadError}<p class="bad small" style="margin:0;">{uploadError}</p>{/if}
			{#if pickerKind === 'file'}{@render linkPicker('file')}{/if}
			{#if data.linkedFiles.length}
				<ul class="o-list">
					{#each data.linkedFiles as f (f.key)}
						<li class="o-row">
							<a href="/files/{encodeURIComponent(f.key)}?inline=1" target="_blank" rel="noopener noreferrer" class="o-main">
								<strong>{f.name}</strong><span class="muted small">{fmtSize(f.size)}</span>
							</a>
							{#if f.link_id}<form method="post" action="?/unlink" use:enhance><input type="hidden" name="link_id" value={f.link_id} /><button class="link-btn small muted">Remove</button></form>{/if}
						</li>
					{/each}
				</ul>
			{/if}
		</section>
	{/if}

	<div class="row" style="flex-wrap:wrap;">
		{#if !show.person}<button type="button" class="btn small ghost" onclick={() => (adding = 'person')}>+ Add person</button>{/if}
		{#if !show.request}<button type="button" class="btn small ghost" onclick={() => (adding = 'request')}>+ Add request</button>{/if}
		{#if !show.meeting}<button type="button" class="btn small ghost" onclick={() => (adding = 'meeting')}>+ Log meeting</button>{/if}
		{#if !show.email}<button type="button" class="btn small ghost" onclick={() => openPicker('email')}>+ Link emails</button>{/if}
		{#if !show.file}
			<button type="button" class="btn small ghost" disabled={uploading} onclick={() => uploadInput?.click()}>{uploading ? 'Uploading…' : '+ Upload files'}</button>
			<button type="button" class="btn small ghost" onclick={() => openPicker('file')}>+ Link files</button>
		{/if}
		{#if data.history.length}<button type="button" class="btn small ghost" onclick={() => (showHistory = !showHistory)}>{showHistory ? 'Hide history' : `History (${data.history.length})`}</button>{/if}
	</div>

	{#if showHistory && data.history.length}
		<section class="card stack">
			<header class="o-head">
				<h2 class="section-title" style="margin:0;">Edit history <span class="count">{data.history.length}</span></h2>
				<a class="link-btn small muted" href="/history">All history →</a>
			</header>
			<ul class="o-list">
				{#each data.history as h (h.id)}
					<li class="o-row">
						<div class="o-main">
							<strong>{h.summary || h.action}</strong>
							<span class="muted small">{[h.editor_name || 'Member', formatTimestamp(h.created_at, data.zone)].filter(Boolean).join(' · ')}</span>
						</div>
						{#if h.restorable}
							<form method="post" action="?/restore" use:enhance onsubmit={(e) => !confirm('Restore this page to before this edit?') && e.preventDefault()}>
								<input type="hidden" name="history_id" value={h.id} /><button class="link-btn small muted">Restore</button>
							</form>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	<Backlinks items={data.backlinks} />
</div>

<style>
	.o-wrap { max-width: 780px; }
	.o-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; }
	.o-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
	.o-link { font-size: 0.88rem; word-break: break-word; }
	.o-prose :global(p:first-child) { margin-top: 0; }
	.o-prose :global(p:last-child) { margin-bottom: 0; }
	.o-list, .o-cards { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
	.o-row, .o-item { padding: 9px 11px; border-radius: 8px; border: 1px solid var(--line); background: color-mix(in srgb, var(--surface-2) 45%, var(--bg)); }
	.o-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
	.o-main { display: flex; flex-direction: column; gap: 2px; text-decoration: none; min-width: 0; flex: 1; }
	.o-main strong { color: var(--fg); font-size: 0.94rem; overflow-wrap: anywhere; }
	.o-main:hover strong { text-decoration: underline; }
	.o-box { padding: 10px; border-radius: 10px; border: 1px solid var(--line); background: color-mix(in srgb, var(--surface-2) 55%, var(--bg)); }
	.o-pick { width: 100%; display: flex; align-items: center; gap: 10px; text-align: left; padding: 7px 10px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--fg); cursor: pointer; }
	.o-pick input[type='checkbox'] { width: auto; margin: 0; pointer-events: none; accent-color: var(--accent, #c5050c); }
	.o-pick:hover:not(:disabled) { background: rgba(255, 255, 255, 0.06); border-color: var(--line); }
	.o-pick.selected { background: rgba(197, 5, 12, 0.14); border-color: rgba(197, 5, 12, 0.45); }
	.o-pick.linked { opacity: 0.55; cursor: default; }
	.o-field { display: flex; flex-direction: column; gap: 4px; font-size: 0.85rem; color: var(--muted); }
	.st-good { background: rgba(34, 197, 94, 0.16); color: #86efac; }
	.st-bad { background: rgba(239, 68, 68, 0.16); color: #fca5a5; }
	.st-blue { background: rgba(59, 130, 246, 0.16); color: #93c5fd; }
	.st-warn { background: rgba(245, 158, 11, 0.16); color: #fcd34d; }
</style>
