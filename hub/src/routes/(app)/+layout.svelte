<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { afterNavigate, beforeNavigate, goto, invalidateAll, replaceState } from '$app/navigation';
	import { page, updated } from '$app/state';
	import CommandPalette from '$lib/components/CommandPalette.svelte';
	import SlashMenu from '$lib/components/SlashMenu.svelte';
	import { canRunBusiness, isExec } from '$lib/perm';
	import { ERRORS, FLASH, initials } from '$lib/ui';

	type SideTeam = { id: number; name: string; kind: 'exec' | 'project' };
	type NavKey = 'home' | 'tasks' | 'meetings' | 'announcements' | 'discord' | 'github' | 'decisions' | 'people' | 'handbook' | 'photos' | 'hive-iphone' | 'site' | 'inbox' | 'history' | 'connect' | 'settings' | 'more';

	let { data, children }: { data: { viewer: import('$lib/types').Viewer; unread: number; openWork: number; myTeams: SideTeam[]; allLeads?: boolean; allTeams: SideTeam[]; kbLabel?: string }; children: Snippet } = $props();

	const ICONS: Partial<Record<NavKey, string>> = {
		home: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>',
		tasks: '<path d="M10 6h10M10 12h10M10 18h10"/><path d="m3.5 6 1.5 1.5L7.5 5M3.5 12l1.5 1.5L7.5 11"/><circle cx="5.25" cy="18" r="1.5"/>',
		meetings: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
		announcements: '<path d="M3 11v2a1 1 0 0 0 1 1h2.5L13 18V6L6.5 10H4a1 1 0 0 0-1 1Z"/><path d="M16.5 8.5a4.5 4.5 0 0 1 0 7"/><path d="M19 6a8 8 0 0 1 0 12"/>',
		discord: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
		github: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
		decisions: '<path d="M12 3 4.5 6.2v5.3c0 4.6 3.1 8.4 7.5 9.5 4.4-1.1 7.5-4.9 7.5-9.5V6.2L12 3Z"/><path d="m9 12 2.1 2.1L15.4 9.8"/>',
		people: '<circle cx="9.5" cy="8.5" r="3.25"/><path d="M3.5 19a6 6 0 0 1 12 0"/><circle cx="17" cy="9.5" r="2.5"/><path d="M16.5 14.5a4.5 4.5 0 0 1 4 4.5"/>',
		handbook: '<path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v15H6.5A1.5 1.5 0 0 0 5 19.5v-15Z"/><path d="M5 19.5A1.5 1.5 0 0 0 6.5 21H19v-3M9 7.5h6"/>',
		photos: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m20.5 15.5-4.5-4.5-6.5 6.5"/>',
		'hive-iphone': '<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M10.5 18h3"/>',
		history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
		inbox: '<rect width="18" height="14" x="3" y="5" rx="2"/><path d="m3 7 9 6 9-6"/>',
		connect: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
		settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>',
		more: '<circle cx="12" cy="12" r="9"/><circle cx="8.25" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="15.75" cy="12" r="1" fill="currentColor" stroke="none"/>'
	};

	const viewer = $derived(data.viewer);
	const links = $derived.by((): [NavKey, string, string][] => [
		['home', '/', 'Home'],
		['meetings', '/meetings', 'Meetings / Events'],
		['handbook', '/handbook', data.kbLabel || 'Knowledge base'],
		...(canRunBusiness(viewer) ? ([['inbox', '/email', 'Email']] as [NavKey, string, string][]) : [])
	]);
	const moreLinks = $derived.by(() => [
		{ key: 'announcements' as NavKey, href: '/announcements', label: 'Announcements' },
		{ key: 'discord' as NavKey, href: '/discord', label: 'Discord archive' },
		{ key: 'github' as NavKey, href: '/github', label: 'GitHub' },
		{ key: 'people' as NavKey, href: '/people', label: 'People' },
		{ key: 'tasks' as NavKey, href: '/tasks', label: 'Tasks' },
		{ key: 'photos' as NavKey, href: '/photos', label: 'Photos' },
		{ key: 'hive-iphone' as NavKey, href: '/hive-iphone', label: 'Hive iPhone' },
		...(isExec(viewer) ? [{ key: 'history' as NavKey, href: '/history', label: 'Edit history', divider: true }] : [])
	]);

	const active = $derived(page.data.active as NavKey | undefined);
	const activeTeamId = $derived(Number(page.url.pathname.match(/^\/teams\/(\d+)(?:\/|$)/)?.[1]) || null);
	const onAllLeads = $derived(/^\/teams\/leads(?:\/|$)/.test(page.url.pathname));
	const myTeamIds = $derived(new Set(data.myTeams.map((t) => t.id)));
	const otherTeams = $derived(data.allTeams.filter((t) => !myTeamIds.has(t.id)));
	const inMore = $derived(moreLinks.some((item) => active === item.key));
	const unread = $derived((page.data.unread as number | undefined) ?? data.unread);

	let cmdkOpen = $state(false);
	let mobileNavOpen = $state(false);
	let mobileMoreOpen = $state(false);
	let mobileWhoOpen = $state(false);
	let isMobile = $state(false);
	let openMenu = $state<'none' | 'more' | 'who'>('none');
	let moreBtn = $state<HTMLButtonElement | null>(null);
	let whoBtn = $state<HTMLButtonElement | null>(null);
	let popEl = $state<HTMLDivElement | null>(null);
	let popPos = $state({ top: 0, left: 0, maxHeight: 0 });
	const activeBtn = () => (openMenu === 'more' ? moreBtn : openMenu === 'who' ? whoBtn : null);

	function closeMobileNav() {
		mobileNavOpen = false;
		mobileWhoOpen = false;
	}

	function positionMenu() {
		const btn = activeBtn();
		if (!btn) return;
		const r = btn.getBoundingClientRect();
		const popW = popEl?.offsetWidth || 228, popH = popEl?.offsetHeight || 220;
		const clampX = (x: number) => Math.max(12, Math.min(x, window.innerWidth - popW - 12));
		popPos =
			openMenu === 'more'
				? { top: Math.max(12, Math.min(r.top - 6, window.innerHeight - popH - 12)), left: Math.min(r.right + 10, window.innerWidth - popW - 12), maxHeight: window.innerHeight - 24 }
				: { top: Math.max(12, r.top - popH - 8), left: clampX(r.left), maxHeight: window.innerHeight - 24 };
	}

	function toggleMenu(which: 'more' | 'who') {
		if (isMobile) {
			if (which === 'more') mobileMoreOpen = !mobileMoreOpen;
			else mobileWhoOpen = !mobileWhoOpen;
			return;
		}
		openMenu = openMenu === which ? 'none' : which;
		if (openMenu !== 'none') (positionMenu(), requestAnimationFrame(positionMenu));
	}

	$effect(() => {
		if (typeof window === 'undefined') return;
		const mq = window.matchMedia('(max-width: 900px)');
		const sync = () => {
			isMobile = mq.matches;
			if (!mq.matches) {
				mobileNavOpen = false;
				mobileWhoOpen = false;
			} else {
				openMenu = 'none';
			}
		};
		sync();
		mq.addEventListener('change', sync);
		return () => mq.removeEventListener('change', sync);
	});

	$effect(() => {
		if (!mobileNavOpen) return;
		if (inMore) mobileMoreOpen = true;
		const prev = document.documentElement.style.overflow;
		document.documentElement.style.overflow = 'hidden';
		const onKey = (e: KeyboardEvent) => {
			if (e.key === 'Escape') {
				e.preventDefault();
				closeMobileNav();
			}
		};
		window.addEventListener('keydown', onKey);
		return () => {
			document.documentElement.style.overflow = prev;
			window.removeEventListener('keydown', onKey);
		};
	});

	$effect(() => {
		if (openMenu === 'none') return;
		const onDown = (e: PointerEvent) => { const t = e.target as Node | null; if (!(t && (activeBtn()?.contains(t) || popEl?.contains(t)))) openMenu = 'none'; };
		const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); const b = activeBtn(); openMenu = 'none'; b?.focus(); } };
		window.addEventListener('pointerdown', onDown);
		window.addEventListener('keydown', onKey);
		window.addEventListener('resize', positionMenu);
		return () => { window.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey); window.removeEventListener('resize', positionMenu); };
	});

	const read = (url: URL) => ({ ok: FLASH[url.searchParams.get('ok') ?? ''] ?? '', err: ERRORS[url.searchParams.get('error') ?? ''] ?? '' });
	let notices = $state({ ...read(page.url), key: 0 });
	let noticeTimer: ReturnType<typeof setTimeout> | null = null;
	function setNotice(next: { ok: string; err: string }) {
		notices = { ...next, key: notices.key + 1 };
		if (noticeTimer) clearTimeout(noticeTimer);
		if (next.ok || next.err) noticeTimer = setTimeout(() => (notices = { ok: '', err: '', key: notices.key }), 5000);
	}

	beforeNavigate(({ willUnload, to }) => {
		if (updated.current && !willUnload && to?.url) location.href = to.url.href;
	});

	afterNavigate(({ type }) => {
		openMenu = 'none';
		closeMobileNav();
		const next = read(page.url);
		if (type !== 'enter' || next.ok || next.err) setNotice(next);
		if (next.ok || next.err) {
			const url = new URL(page.url);
			url.searchParams.delete('ok');
			url.searchParams.delete('error');
			if (type === 'enter') setTimeout(() => replaceState(url, page.state));
			else replaceState(url, page.state);
		}
	});

	// Intercept standard POST forms so inline actions refresh smoothly without losing scroll position.
	onMount(() => {
		const onSubmit = async (e: SubmitEvent) => {
			if (e.defaultPrevented) return;
			const form = e.target;
			if (!(form instanceof HTMLFormElement)) return;
			if ((form.getAttribute('method') ?? form.method ?? 'get').toLowerCase() !== 'post') return;
			if (form.hasAttribute('data-sveltekit-reload') || form.hasAttribute('data-native-submit') || form.target) return;
			if (form.dataset.submitting === '1') return e.preventDefault();

			const submitter = e.submitter instanceof HTMLButtonElement || e.submitter instanceof HTMLInputElement ? e.submitter : null;
			const targetAction = submitter?.getAttribute('formaction') || form.getAttribute('action') || '';
			const targetPath = new URL(targetAction || location.href, location.href).pathname;
			if (targetAction.includes('?/') && /^\/(handbook|decisions|history|forms\/club-needs)(\/|$)/.test(targetPath)) return;

			e.preventDefault();
			form.dataset.submitting = '1';
			const scrollX = window.scrollX, scrollY = window.scrollY;
			try {
				let body: FormData;
				try { body = submitter ? new FormData(form, submitter) : new FormData(form); } catch { body = new FormData(form); }
				const action = submitter?.getAttribute('formaction') ? submitter.formAction : form.action || location.href;
				const isSkAction = action.includes('?/');
				const res = await fetch(action, {
					method: 'POST',
					body,
					redirect: 'follow',
					credentials: 'same-origin',
					headers: { accept: 'application/json', ...(isSkAction ? { 'x-sveltekit-action': 'true' } : {}) }
				});
				if (!res.ok) {
					const detail = (await res.text().catch(() => '')).trim();
					return setNotice({ ok: '', err: detail && detail.length < 160 && !detail.startsWith('<') ? detail : `Could not save that change (${res.status}). Try again.` });
				}
				let nextUrl = res.url || location.href;
				if ((res.headers.get('content-type') ?? '').includes('application/json')) {
					const payload = (await res.json().catch(() => null)) as { type?: string; location?: string; error?: { message?: string }; status?: number; ok?: boolean } | null;
					if (payload?.type === 'redirect' && typeof payload.location === 'string') {
						nextUrl = payload.location;
					} else if (payload?.type === 'error' || payload?.type === 'failure') {
						return setNotice({ ok: '', err: payload.error?.message || `Could not save that change (${payload.status ?? res.status}). Try again.` });
					} else if (payload?.type === 'success' || payload?.ok) {
						nextUrl = location.href;
					}
				}
				const dest = new URL(nextUrl, location.href);
				if (dest.origin !== location.origin) return void (location.href = dest.href);
				const nextNotice = read(dest);
				const samePath = dest.pathname === location.pathname;
				if (samePath) {
					if (nextNotice.ok || nextNotice.err) setNotice(nextNotice);
					dest.searchParams.delete('ok');
					dest.searchParams.delete('error');
				}
				form.dispatchEvent(new CustomEvent('hubsubmitted', { bubbles: true }));
				form.closest('dialog')?.close();
				try {
					if (samePath && dest.search === location.search) await invalidateAll();
					else await goto(dest.pathname + dest.search + dest.hash, { invalidateAll: true, noScroll: samePath });
					if (samePath) requestAnimationFrame(() => window.scrollTo(scrollX, scrollY));
				} catch {
					location.href = dest.pathname + dest.search + dest.hash;
				}
			} catch {
				setNotice({ ok: '', err: 'Network error while saving. Try again.' });
			} finally {
				delete form.dataset.submitting;
			}
		};
		document.addEventListener('submit', onSubmit);
		return () => document.removeEventListener('submit', onSubmit);
	});
</script>

{#snippet navIcon(key: NavKey)}
	<svg class="nav-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{@html ICONS[key] ?? ''}</svg>
{/snippet}

{#snippet teamLink(t: SideTeam, extraClass = '')}
	<a class={extraClass || undefined} href="/teams/{t.id}" aria-current={activeTeamId === t.id ? 'page' : undefined} onclick={closeMobileNav}>
		<span class="nav-team-dot" class:exec={t.kind === 'exec'} aria-hidden="true"></span>
		<span class="nav-team-name">{t.name}</span>
	</a>
{/snippet}

{#snippet toast(kind: 'ok' | 'err', text: string)}
	<div class="system-notice {kind}" data-system-notice role={kind === 'ok' ? 'status' : 'alert'}>
		<span class="system-notice-icon" aria-hidden="true">{kind === 'ok' ? '✓' : '!'}</span>
		<div class="system-notice-text">{text}</div>
		<button type="button" class="system-notice-close" aria-label="Dismiss" onclick={() => (notices = { ok: '', err: '', key: notices.key })}>×</button>
	</div>
{/snippet}

<div class="app">
	<header class="mobile-topbar">
		<button type="button" class="mobile-menu-btn" aria-label={mobileNavOpen ? 'Close navigation' : 'Open navigation'} aria-expanded={mobileNavOpen} aria-controls="app-sidebar" onclick={() => (mobileNavOpen = !mobileNavOpen)}>
			<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
				<rect x="3" y="4" width="18" height="16" rx="2.5" /><line x1="9" y1="4" x2="9" y2="20" />
			</svg>
		</button>
		<a href="/" class="brand"><img src="/badge.svg" alt="" width="28" height="26" /><span class="brand-text">The <span class="brand-hub">Hub</span></span></a>
		<button type="button" class="mobile-search-btn" onclick={() => (cmdkOpen = true)} aria-label="Search Hub or ask Badge">
			<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
			<span>Search / Badge</span>
		</button>
	</header>
	{#if mobileNavOpen}
		<button type="button" class="sidebar-scrim" aria-label="Close navigation" onclick={(e) => { e.preventDefault(); e.stopPropagation(); closeMobileNav(); }}></button>
	{/if}
	<aside id="app-sidebar" class="sidebar" class:mobile-open={mobileNavOpen}>
		<div class="brand-row">
			<a href="/" class="brand" onclick={closeMobileNav}><img src="/badge.svg" alt="" width="30" height="28" /><span class="brand-text">The <span class="brand-hub">Hub</span></span></a>
			<div class="brand-row-actions">
				<a href="https://agenticaiuw.com" class="site-back-btn" title="Back to agenticaiuw.com">Website ↗</a>
				<button type="button" class="sidebar-close-btn" aria-label="Close navigation" onclick={closeMobileNav}>×</button>
			</div>
		</div>
		<button type="button" class="sidebar-cmdk-btn" onclick={() => (cmdkOpen = true)} aria-label="Search Hub or ask Badge">
			<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
			<span>Search / Badge</span>
			<kbd>⌘K</kbd>
		</button>
		<nav class="nav" aria-label="Main">
			{#each links as [key, href, label]}
				<a {href} aria-current={active === key || (key === 'handbook' && active === 'site') ? 'page' : undefined} onclick={closeMobileNav}>
					{@render navIcon(key)}<span>{label}</span>
					{#if key === 'home' && data.openWork}<span class="nav-count" aria-label="{data.openWork} open tasks">{data.openWork}</span>{/if}
					{#if key === 'inbox' && unread}<span class="nav-count" aria-label="{unread} open emails">{unread}</span>{/if}
				</a>
			{/each}
			<button type="button" class="nav-more-btn" class:is-open={isMobile ? mobileMoreOpen : openMenu === 'more'} class:is-expanded={isMobile && mobileMoreOpen} bind:this={moreBtn} aria-haspopup={isMobile ? undefined : 'menu'} aria-expanded={isMobile ? mobileMoreOpen : openMenu === 'more'} aria-controls={isMobile ? 'nav-more-inline' : 'nav-more-menu'} aria-current={inMore ? 'page' : undefined} onclick={() => toggleMenu('more')}>
				{@render navIcon('more')}<span>More</span>
				<svg class="nav-more-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
			</button>
			{#if isMobile && mobileMoreOpen}
				<div id="nav-more-inline" class="nav-more-inline">
					{#each moreLinks as item (item.key)}
						{#if item.divider}<div class="nav-more-sep" role="separator"></div>{/if}
						<a href={item.href} aria-current={active === item.key ? 'page' : undefined} onclick={closeMobileNav}>{@render navIcon(item.key)}<span>{item.label}</span></a>
					{/each}
				</div>
			{/if}
			{#if data.myTeams.length || data.allLeads}
				<div class="nav-section"><span class="nav-section-label">{data.myTeams.length + (data.allLeads ? 1 : 0) === 1 ? 'My team' : 'My teams'}</span></div>
				{#each data.myTeams.filter((t) => t.kind === 'exec') as t (t.id)}{@render teamLink(t)}{/each}
				{#if data.allLeads}<a href="/teams/leads" aria-current={onAllLeads ? 'page' : undefined} onclick={closeMobileNav}><span class="nav-team-dot" aria-hidden="true"></span><span class="nav-team-name">All Leads</span></a>{/if}
				{#each data.myTeams.filter((t) => t.kind !== 'exec') as t (t.id)}{@render teamLink(t)}{/each}
			{/if}
			{#if otherTeams.length}
				<div class="nav-section"><span class="nav-section-label">All teams</span></div>
				{#each otherTeams as t (t.id)}{@render teamLink(t, 'nav-other-team')}{/each}
			{/if}
		</nav>
		<div class="who">
			{#if isMobile && mobileWhoOpen}
				<div id="who-inline-menu" class="who-inline-menu" role="menu" aria-label="Account menu">
					<a href="/people/{viewer.id}" role="menuitem" aria-current={page.url.pathname === `/people/${viewer.id}` ? 'page' : undefined} onclick={closeMobileNav}>
						<svg class="nav-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="3.5" /><path d="M5 19.5a7 7 0 0 1 14 0" /></svg>
						<span class="nav-more-label">Profile</span>
					</a>
					<a href="/connect" role="menuitem" aria-current={active === 'connect' ? 'page' : undefined} onclick={closeMobileNav}>{@render navIcon('connect')}<span class="nav-more-label">MCP & CLI</span></a>
					<a href="/settings" role="menuitem" aria-current={active === 'settings' ? 'page' : undefined} onclick={closeMobileNav}>{@render navIcon('settings')}<span class="nav-more-label">Settings</span></a>
					<div class="nav-more-sep" role="separator"></div>
					<form method="post" action="/logout" data-sveltekit-reload>
						<button class="who-menu-btn who-signout" role="menuitem">
							<svg class="nav-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></svg>
							<span class="nav-more-label">Sign out</span>
						</button>
					</form>
				</div>
			{/if}
			<button type="button" class="who-btn" class:is-open={isMobile ? mobileWhoOpen : openMenu === 'who'} bind:this={whoBtn} aria-haspopup="menu" aria-expanded={isMobile ? mobileWhoOpen : openMenu === 'who'} aria-controls={isMobile ? 'who-inline-menu' : 'who-menu'} title={viewer.name} onclick={() => toggleMenu('who')}>
				<span class="avatar" aria-hidden="true">{initials(viewer.name)}</span>
				<span class="who-text">{viewer.name}</span>
				<svg class="who-dots" viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.75" /><circle cx="12" cy="12" r="1.75" /><circle cx="19" cy="12" r="1.75" /></svg>
			</button>
		</div>
	</aside>

	{#if openMenu === 'more'}
		<div id="nav-more-menu" class="nav-more-pop" role="menu" aria-label="More pages" bind:this={popEl} style="top:{popPos.top}px;left:{popPos.left}px;max-height:{popPos.maxHeight}px">
			{#each moreLinks as item (item.key)}
				{#if item.divider}<div class="nav-more-sep" role="separator"></div>{/if}
				<a href={item.href} role="menuitem" aria-current={active === item.key ? 'page' : undefined} onclick={() => (openMenu = 'none')}>{@render navIcon(item.key)}<span class="nav-more-label">{item.label}</span></a>
			{/each}
		</div>
	{:else if openMenu === 'who'}
		<div id="who-menu" class="nav-more-pop who-pop" role="menu" aria-label="Account menu" bind:this={popEl} style="top:{popPos.top}px;left:{popPos.left}px">
			<a href="/people/{viewer.id}" role="menuitem" aria-current={page.url.pathname === `/people/${viewer.id}` ? 'page' : undefined} onclick={() => (openMenu = 'none')}>
				<svg class="nav-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="3.5" /><path d="M5 19.5a7 7 0 0 1 14 0" /></svg>
				<span class="nav-more-label">Profile</span>
			</a>
			<a href="/connect" role="menuitem" aria-current={active === 'connect' ? 'page' : undefined} onclick={() => (openMenu = 'none')}>{@render navIcon('connect')}<span class="nav-more-label">MCP & CLI</span></a>
			<a href="/settings" role="menuitem" aria-current={active === 'settings' ? 'page' : undefined} onclick={() => (openMenu = 'none')}>{@render navIcon('settings')}<span class="nav-more-label">Settings</span></a>
			<div class="nav-more-sep" role="separator"></div>
			<form method="post" action="/logout" data-sveltekit-reload>
				<button class="who-menu-btn who-signout" role="menuitem">
					<svg class="nav-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><polyline points="16 17 21 12 16 7" /><line x1="21" y1="12" x2="9" y2="12" /></svg>
					<span class="nav-more-label">Sign out</span>
				</button>
			</form>
		</div>
	{/if}

	<main class="main">
		{#if notices.ok || notices.err}
			{#key notices.key}
				<div class="system-notices">
					{#if notices.ok}{@render toast('ok', notices.ok)}{/if}
					{#if notices.err}{@render toast('err', notices.err)}{/if}
				</div>
			{/key}
		{/if}
		<div class="content">{#key active === 'inbox' ? '/email' : page.url.pathname}{@render children()}{/key}</div>
		<SlashMenu global />
		<CommandPalette bind:open={cmdkOpen} />
	</main>
</div>

<style>
	.sidebar-cmdk-btn { flex: none; display: flex; align-items: center; gap: 8px; width: 100%; margin: 0; padding: 7px 10px; border-radius: 9px; border: 1px solid var(--line); background: color-mix(in srgb, var(--surface-2) 65%, var(--bg)); color: var(--muted); font: 500 0.84rem/1.2 var(--sans); cursor: pointer; transition: border-color 0.14s, color 0.14s, background-color 0.14s; }
	.sidebar-cmdk-btn:hover { border-color: color-mix(in srgb, var(--blue, #60a5fa) 45%, var(--line)); color: var(--fg); background: var(--raised); }
	.sidebar-cmdk-btn kbd { margin-left: auto; font: 600 0.7rem/1.1 var(--sans); padding: 2px 5px; border-radius: 5px; background: var(--surface); border: 1px solid var(--line); color: var(--muted); }
	.brand-row-actions { display: inline-flex; align-items: center; gap: 6px; flex: none; }
	.sidebar-close-btn { display: none; width: 30px; height: 30px; border: 0; border-radius: 9px; background: transparent; color: var(--muted); font-size: 20px; line-height: 1; cursor: pointer; align-items: center; justify-content: center; }
	.sidebar-close-btn:hover { background: var(--surface-2); color: var(--fg); }
	.nav-more-inline { display: flex; flex-direction: column; gap: 2px; padding: 2px 0 4px 12px; margin-left: 12px; border-left: 1px solid var(--line); }
	.nav-more-btn.is-expanded .nav-more-chevron { transform: rotate(90deg); opacity: 0.95; }
	.who-inline-menu { display: flex; flex-direction: column; gap: 2px; margin-bottom: 8px; padding: 6px; border-radius: 12px; border: 1px solid var(--line-strong); background: var(--surface); }
	.who-inline-menu a, .who-inline-menu .who-menu-btn { width: 100%; border: 0; background: none; cursor: pointer; text-align: left; font: inherit; display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 9px; color: var(--muted); text-decoration: none; transition: background-color 0.12s, color 0.12s; }
	.who-inline-menu a:hover, .who-inline-menu .who-menu-btn:hover { color: var(--fg); background: var(--surface-2); }
	.who-inline-menu a[aria-current='page'] { color: var(--fg); background: var(--surface-3); }
	.who-inline-menu a[aria-current='page'] .nav-icon { color: var(--accent); opacity: 1; }
	.who-inline-menu form { margin: 0; }
	.who-inline-menu .who-signout:hover, .who-inline-menu .who-signout:hover .nav-more-label { color: var(--bad, #f87171); }
	@media (max-width: 900px) {
		.sidebar-cmdk-btn { display: none; }
		.sidebar-close-btn { display: inline-flex; }
	}
</style>
