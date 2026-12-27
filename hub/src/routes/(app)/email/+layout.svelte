<script lang="ts">
	import type { Snippet } from 'svelte';
	import { page } from '$app/state';
	import { disableScrollHandling, goto, invalidateAll, onNavigate } from '$app/navigation';
	import PageHead from '$lib/components/PageHead.svelte';
	import { avatarHue, dayGroup, initials, listDate, sentEmailHref } from '$lib/ui';
	import type { LayoutData } from './$types';

	let { data, children }: { data: LayoutData; children: Snippet } = $props();
	const current = $derived(page.params.id ? Number(page.params.id) : null);
	const isSentLog = $derived(page.route.id?.startsWith('/(app)/email/sent') ?? false);
	const composing = $derived(page.route.id === '/(app)/email/new');
	let listPane: HTMLElement;
	let mobileList: { folder: string; y: number } | undefined;

	let searchText = $state('');
	let selectMode = $state(false);
	let selected = $state<number[]>([]);
	let lastIdx = $state<number | null>(null);
	let bulkBusy = $state(false);
	$effect(() => {
		searchText = data.q ?? '';
	});

	const visibleIds = $derived(data.threads.map((t) => t.id));
	const selectedSet = $derived(new Set(selected));
	const activeSelected = $derived(visibleIds.filter((id) => selectedSet.has(id)));
	const allSelected = $derived(visibleIds.length > 0 && activeSelected.length === visibleIds.length);

	const mailUrl = (show = data.show, auto = data.showAuto, q = data.q) => {
		const p = new URLSearchParams();
		if (show !== 'open') p.set('show', show);
		if (show === 'sent' && auto) p.set('auto', '1');
		if (q) p.set('q', q);
		return `/email${p.size ? `?${p}` : ''}`;
	};

	const sentHref = (r: { id: number; thread_id: number | null }) => sentEmailHref(r, data.showAuto, data.q);
	const threadHref = (id: number) => (data.q ? `/email/${id}?q=${encodeURIComponent(data.q)}` : `/email/${id}`);
	const activeSentId = $derived.by(() => {
		if (data.show !== 'sent') return null;
		if (isSentLog) return current;
		const s = page.url.searchParams.get('sent');
		return s && /^\d+$/.test(s) ? Number(s) : (data.sent.find((r) => r.thread_id === current)?.id ?? null);
	});

	function toggleThread(id: number, checked: boolean, shiftKey: boolean) {
		const idx = visibleIds.indexOf(id);
		const next = new Set(activeSelected);
		if (shiftKey && lastIdx !== null && idx >= 0) {
			for (let i = Math.min(lastIdx, idx); i <= Math.max(lastIdx, idx); i++) {
				checked ? next.add(visibleIds[i]) : next.delete(visibleIds[i]);
			}
		} else checked ? next.add(id) : next.delete(id);
		selected = [...next];
		lastIdx = idx;
	}

	async function runEmailBulk(op: 'done' | 'open' | 'read') {
		if (!activeSelected.length || bulkBusy) return;
		bulkBusy = true;
		try {
			const fd = new FormData();
			fd.set('op', op);
			for (const id of activeSelected) fd.append('id', String(id));
			const res = await fetch('/email?/bulk', { method: 'POST', body: fd, headers: { accept: 'application/json' } });
			if (res.ok) {
				const movedCurrent = current !== null && activeSelected.includes(current) && ((op === 'done' && data.show === 'open') || (op === 'open' && data.show === 'done'));
				selected = [];
				lastIdx = null;
				selectMode = false;
				if (movedCurrent) await goto(data.show === 'open' ? '/email' : '/email?show=done');
				else await invalidateAll();
			}
		} finally {
			bulkBusy = false;
		}
	}

	onNavigate(({ to, type }) => {
		if (type !== 'link' || !to?.route.id?.startsWith('/(app)/email') || to.url.hash) return;
		const toPane = Boolean(to.params?.id || to.route.id === '/(app)/email/new');
		const fromPane = current !== null || composing;
		if (getComputedStyle(listPane).position === 'sticky') {
			if (toPane) disableScrollHandling();
		} else if (!fromPane && toPane) mobileList = { folder: data.show, y: window.scrollY };
		else if (fromPane && !toPane && mobileList?.folder === (to.url.searchParams.get('show') ?? 'open')) {
			const y = mobileList.y;
			return () => window.scrollTo(0, y);
		}
	});

	function byDay<T>(rows: T[], when: (row: T) => string) {
		const by = new Map<string, T[]>();
		for (const r of rows) {
			const label = dayGroup(when(r), data.zone);
			(by.get(label) ?? by.set(label, []).get(label)!).push(r);
		}
		return [...by, ].map(([label, list]) => ({ label, rows: list }));
	}
	const groups = $derived(byDay(data.threads, (t) => t.last_at));
	const sentGroups = $derived(byDay(data.sent, (r) => r.created_at));
	const folders: ['open' | 'done' | 'sent', string][] = [['open', 'Open'], ['done', 'Done'], ['sent', 'Sent']];
	const clip = 'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48';
</script>

<div class="mail-wrap">
	<div class="mail" class:reading={current !== null || composing} class:sending={data.show === 'sent' && current === null && !composing}>
		<div class="head">
			<PageHead title="Email">
				{#snippet actions()}
					<a class="btn primary" href={data.show === 'open' ? '/email/new' : `/email/new?show=${data.show}`} aria-current={composing ? 'page' : undefined}>Send email</a>
				{/snippet}
			</PageHead>
		</div>
		{#key data.show}
			<section bind:this={listPane} class="list-pane card" aria-label="Email">
				<div class="list-tabs">
					<div class="list-tabs-row">
						<nav class="seg" aria-label="Folder">{#each folders as [val, text]}<a href={val === 'open' ? '/email' : `/email?show=${val}`} aria-current={val === data.show ? 'page' : undefined}>{text}</a>{/each}</nav>
						{#if data.show === 'sent'}
							<button type="button" class="btn small ghost" class:active-btn={data.showAuto} onclick={() => goto(mailUrl('sent', !data.showAuto, data.q), { keepFocus: true })}>
								{data.showAuto ? 'Hide auto' : 'Show auto'}
							</button>
						{:else if data.threads.length}
							<button type="button" class="btn small ghost" class:active-btn={selectMode || activeSelected.length > 0} onclick={() => (selectMode || activeSelected.length ? ((selected = []), (lastIdx = null), (selectMode = false)) : (selectMode = true))}>
								{selectMode || activeSelected.length ? 'Done' : 'Select'}
							</button>
						{/if}
					</div>
					<form class="mail-search" method="get" action="/email" onsubmit={(e) => { e.preventDefault(); goto(mailUrl(data.show, data.showAuto, searchText.trim()), { keepFocus: true }); }}>
						{#if data.show !== 'open'}<input type="hidden" name="show" value={data.show} />{/if}
						{#if data.show === 'sent' && data.showAuto}<input type="hidden" name="auto" value="1" />{/if}
						<input type="search" name="q" bind:value={searchText} placeholder="Search emails…" aria-label="Search emails" />
						{#if data.q}<button type="button" class="icon-btn small" onclick={() => ((searchText = ''), goto(mailUrl(data.show, data.showAuto, ''), { keepFocus: true }))}>×</button>{/if}
					</form>
					{#if data.q}<p class="muted small" style="margin:6px 2px 0;">{data.show === 'sent' ? data.sent.length : data.threads.length} matching “{data.q}”</p>{/if}
					{#if selectMode || activeSelected.length}
						<div class="mail-bulk-bar">
							<label class="check small" style="margin:0;">
								<input type="checkbox" checked={allSelected} onchange={(e) => (selected = e.currentTarget.checked ? [...visibleIds] : [])} />
								<span>{activeSelected.length ? `${activeSelected.length} selected` : 'All'}</span>
							</label>
							{#if activeSelected.length}
								<div style="display:flex;gap:6px;">
									<button type="button" class="btn small primary" disabled={bulkBusy} onclick={() => runEmailBulk(data.show !== 'done' ? 'done' : 'open')}>{data.show !== 'done' ? 'Mark done' : 'Reopen'}</button>
									<button type="button" class="btn small" disabled={bulkBusy} onclick={() => runEmailBulk('read')}>Read</button>
								</div>
							{/if}
						</div>
					{/if}
				</div>
				{#if data.show === 'sent'}
					{#each sentGroups as g (g.label)}
						<h2 class="group">{g.label}</h2>
						<ul class="rows">
							{#each g.rows as r (r.id)}
								<li>
									<a href={sentHref(r)} class="row" aria-current={r.id === activeSentId ? 'page' : undefined}>
										<span class="pic" style="--hue:{avatarHue(r.to_email)}" aria-hidden="true">{initials(r.to_email.split(/[\s,]/)[0])}</span>
										<span class="sender">{r.to_email}</span>
										<time class="when" datetime={r.created_at}>{listDate(r.created_at, data.zone)}</time>
										<span class="subject">{r.subject}</span>
										<span class="preview">{#if r.status !== 'sent'}{@const st = r.status === 'failed' && r.error.startsWith('Partially sent') ? 'partial' : r.status}<span class="pill mail-{st}">{st}</span> {/if}{r.kind === 'inbox' ? '' : r.kind}</span>
									</a>
								</li>
							{/each}
						</ul>
					{:else}
						<div class="list-empty"><p class="empty">No emails yet.</p></div>
					{/each}
				{:else if data.threads.length}
					{#each groups as g (g.label)}
						<h2 class="group">{g.label}</h2>
						<ul class="rows">
							{#each g.rows as t (t.id)}
								<li class="row-wrap" class:is-selected={selectedSet.has(t.id)} class:is-selecting={selectMode || activeSelected.length > 0}>
									{#if selectMode || activeSelected.length}
										<label class="mail-check"><input type="checkbox" aria-label="Select {t.subject}" checked={selectedSet.has(t.id)} onclick={(e) => toggleThread(t.id, e.currentTarget.checked, e.shiftKey)} /></label>
									{/if}
									<a
										href={threadHref(t.id)}
										class="row"
										class:unread={t.unread && t.status === 'open' && t.id !== current}
										aria-current={t.id === current ? 'page' : undefined}
										onclick={(e) => {
											if (!selectMode && !activeSelected.length) return;
											if ((e.target as HTMLElement)?.closest('input[type="checkbox"]')) return;
											e.preventDefault();
											toggleThread(t.id, !selectedSet.has(t.id), e.shiftKey);
										}}
									>
										<span class="pic" style="--hue:{avatarHue(t.who)}" aria-hidden="true">{initials(t.who)}</span>
										<span class="sender">{t.who}{#if t.count > 1}<span class="sender-n"> {t.count}</span>{/if}</span>
										<time class="when" datetime={t.last_at}>{listDate(t.last_at, data.zone)}</time>
										<span class="subject">{t.subject}</span>
										{#if t.files}<svg class="clip" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d={clip} /></svg>{/if}
										<span class="preview">{t.preview}</span>
									</a>
								</li>
							{/each}
						</ul>
					{/each}
				{:else}
					<div class="list-empty"><p class="empty">{data.show === 'done' ? 'Nothing marked done yet.' : 'No email waiting.'}</p></div>
				{/if}
			</section>
		{/key}
		{#key page.url.pathname}
			<section class="read-pane">{@render children()}</section>
		{/key}
	</div>
</div>

<style>
	.mail-wrap { container-type: inline-size; }
	.mail { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0 16px; align-items: start; }
	.mail.reading .head, .mail.reading .list-pane, .mail:not(.reading) .read-pane { display: none; }
	.mail.sending .read-pane { display: block; order: -1; margin-bottom: 16px; }
	.mail.sending .head { order: -2; }
	.list-pane { padding: 0; overflow: hidden; }
	@container (min-width: 760px) {
		.mail.sending .read-pane { order: 0; margin-bottom: 0; }
		.mail { grid-template-columns: minmax(270px, 340px) minmax(0, 1fr); }
		.head { grid-column: 1 / -1; }
		.mail.reading .head, .mail.reading .list-pane, .mail:not(.reading) .read-pane { display: block; }
		.list-pane, .read-pane { position: sticky; top: 16px; max-height: calc(100dvh - 32px); overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; scrollbar-gutter: stable; }
	}
	.list-tabs { position: sticky; top: 0; z-index: 1; padding: 12px 12px 10px; background: var(--surface); border-bottom: 1px solid var(--line); }
	.group { margin: 0; padding: 12px 14px 4px; font: 600 12.5px/1.4 var(--sans); color: var(--muted); }
	.rows { list-style: none; margin: 0; padding: 0; }
	.row { display: grid; grid-template-columns: 32px minmax(0, 1fr) auto; column-gap: 10px; row-gap: 1px; align-items: baseline; padding: 9px 12px 9px 9px; border-left: 3px solid transparent; border-bottom: 1px solid var(--line); color: inherit; text-decoration: none; }
	.row:hover { background: var(--surface-2); }
	.row[aria-current='page'] { background: var(--surface-3); }
	.pic { grid-row: 1 / span 3; align-self: start; display: grid; place-items: center; width: 32px; height: 32px; margin-top: 2px; border-radius: 50%; background: oklch(0.46 0.09 var(--hue)); color: #fff; font: 600 12.5px/1 var(--sans); }
	.sender, .subject, .preview { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.sender { font-size: 14.5px; }
	.sender-n { margin-left: 4px; color: var(--muted); font-weight: 400; }
	.when { font-size: 12.5px; color: var(--muted); white-space: nowrap; }
	.subject { grid-column: 2; font-size: 13.5px; }
	.clip { grid-column: 3; justify-self: end; align-self: center; color: var(--muted); }
	.preview { grid-column: 2 / -1; font-size: 13px; color: var(--muted); }
	.row.unread { border-left-color: var(--accent); }
	.row.unread .sender { font-weight: 650; }
	.row.unread .subject { font-weight: 650; color: var(--accent); }
	.list-empty { padding: 16px; }
	.list-tabs-row, .mail-bulk-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
	.active-btn { color: var(--accent); }
	.mail-search { display: flex; align-items: center; gap: 6px; margin-top: 8px; }
	.mail-search input { flex: 1; min-width: 0; min-height: 34px; padding: 5px 10px; font-size: 13.5px; }
	.mail-bulk-bar { flex-wrap: wrap; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--line); }
	.row-wrap { display: flex; align-items: stretch; }
	.row-wrap > .row { flex: 1; min-width: 0; }
	.row-wrap.is-selecting { cursor: pointer; user-select: none; }
	.row-wrap.is-selected { background: color-mix(in srgb, var(--accent) 10%, transparent); }
	.mail-check { display: flex; align-items: center; padding: 0 4px 0 10px; border-bottom: 1px solid var(--line); cursor: pointer; }
	/* Shared reader/compose styles for /email/[id] and /email/new */
	.read-pane :global(.read) { padding: 0; min-width: 0; }
	.read-pane :global(.read-head) { position: sticky; top: 0; z-index: 1; padding: 11px 16px; background: var(--surface); border-bottom: 1px solid var(--line); border-radius: var(--radius) var(--radius) 0 0; }
	@container (min-width: 760px) { .read-pane :global(.back) { display: none; } }
	.read-pane :global(.tools) { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
	.read-pane :global(.tools .btn) { min-height: 32px; padding: 0 11px; }
	.read-pane :global(.steps) { display: inline-flex; gap: 2px; margin-left: auto; }
	.read-pane :global(.icon-btn.off) { opacity: 0.35; cursor: default; }
	.read-pane :global(.read .subject) { margin: 10px 0 0; font: 600 19px/1.36 var(--display); overflow-wrap: anywhere; }
	.read-pane :global(.msg) { display: grid; gap: 12px; min-width: 0; padding: 14px 16px; }
	.read-pane :global(.msg-head) { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 12px; }
	.read-pane :global(.msg-head .pic), .read-pane :global(.folded .pic) { display: grid; place-items: center; flex: none; width: 36px; height: 36px; border-radius: 50%; background: oklch(0.46 0.09 var(--hue)); color: #fff; font: 600 13px/1 var(--sans); }
	.read-pane :global(.msg-who) { flex: 1 1 220px; min-width: 0; overflow-wrap: anywhere; }
	.read-pane :global(.msg-side) { display: grid; justify-items: end; gap: 2px; margin-left: auto; }
	.read-pane :global(.bcc-fold > summary) { cursor: pointer; text-decoration: underline; }
	.read-pane :global(.bcc-all) { margin-top: 4px; padding: 8px 10px; max-height: 200px; overflow-y: auto; border-radius: 8px; background: var(--surface-2); overflow-wrap: anywhere; }
	.read-pane :global(.body-frame) { display: block; width: 100%; min-height: 60px; border: 0; background: transparent; visibility: hidden; animation: frame-show 0s 2s forwards; }
	@keyframes frame-show { to { visibility: visible; } }
	.read-pane :global(.compose) { display: grid; gap: 10px; padding: 14px 16px 16px; }
	.read-pane :global(.addr) { display: flex; align-items: center; gap: 10px; border-bottom: 1px solid var(--line-strong); }
	.read-pane :global(.addr label) { flex: none; width: 56px; color: var(--muted); font-size: 14px; }
	.read-pane :global(.addr input) { flex: 1; min-width: 0; border: 0; background: transparent; box-shadow: none; padding-inline: 0; }
	.read-pane :global(.addr input:focus) { outline: none; }
	.read-pane :global(.addr:focus-within) { border-bottom-color: var(--accent); }
	.read-pane :global(.toggles) { display: flex; gap: 10px; font-size: 14px; }
	.read-pane :global(.bcc-row) { align-items: flex-start; padding-block: 4px; }
	.read-pane :global(.bcc-row label) { padding-top: 8px; }
	.read-pane :global(.bcc-box) { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
	.read-pane :global(.bcc-box input) { flex: 1 1 120px; min-height: 34px; }
	.read-pane :global(.member-chip) { display: inline-flex; align-items: center; gap: 4px; padding: 3px 6px 3px 10px; border-radius: 999px; background: var(--surface-3); font-size: 13px; }
	.read-pane :global(.chip-x) { width: 20px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: none; color: var(--muted); cursor: pointer; }
	.read-pane :global(.compose-hint) { margin: -4px 0 0; padding-left: 66px; }
	@media (max-width: 520px) { .read-pane :global(.compose-hint) { padding-left: 0; } }
</style>
