<script lang="ts">
	import { onMount } from 'svelte';
	import { richHtml, site } from '$lib/site';
	const { project } = site();
	// What people download: GitHub builds each one from the repo's main branch on every push, and /latest/ always
	// serves the newest. A Mac build runs on every Mac (Apple silicon and Intel in one file).
	const builds = 'https://github.com/agenticaiuw/hive/releases/download/latest/';
	// One download gets you started: the Mac and Windows apps include Hive Server built in, so Hive runs right on
	// your computer with your own Claude or ChatGPT sign-in. Other devices connect peer-to-peer over encrypted Iroh QUIC.
	type Computer = 'mac' | 'windows' | 'linux';
	const computers: Record<Computer, { name: string; app?: string; server?: string }> = {
		mac: { name: 'Mac', app: 'Hive-Mac.dmg', server: 'Hive-Server.dmg' },
		windows: { name: 'Windows', app: 'hive-windows.exe', server: 'hive-server-windows.exe' },
		linux: { name: 'Linux' }
	};
	const extension = 'Hive-Browser.zip';
	// The puzzle piece that stands for the browser extension, in the hero and on slide 2.
	const puzzle = 'M9 4.5a2 2 0 1 1 4 0V6h3.5A1.5 1.5 0 0 1 18 7.5V11h1.5a2 2 0 1 1 0 4H18v3.5a1.5 1.5 0 0 1-1.5 1.5H13v-1.5a2 2 0 1 0-4 0V20H5.5A1.5 1.5 0 0 1 4 18.5V15h1.5a2 2 0 1 0 0-4H4V7.5A1.5 1.5 0 0 1 5.5 6H9V4.5Z';
	const apk = 'Hive-Android.apk';
	// Anyone with a computer self-signs Hive with their own free Apple ID through SideStore: no registration and no
	// device cap, and the source feed keeps it updated. This unsigned build is what the feed installs.
	const ipa = 'Hive-Unsigned.ipa';
	const source = 'https://agenticaiuw.github.io/hive/source.json';
	// Developer Mode shows up in Settings only once the iPhone has been paired with a computer via SideStore's USB setup.
	const DEV_MODE = 'First-time iPhone setup: after plugging into your computer, turn on Settings > Privacy & Security > Developer Mode and restart if prompted.';
	// A cloud server has no browser: this one command fetches the Linux build for its processor.
	const linux = `curl -fLo hive-server ${builds}hive-server-linux-$(uname -m) && chmod +x hive-server && sudo ./hive-server`;
	const APP_NOTE = 'Includes Hive built in. Open it, sign in to Claude or ChatGPT, and start right on your computer — or pair it to an existing Hive.';
	const SERVER_NOTE = 'For a computer that stays on 24/7, like an old laptop at home.';
	const MAC_INSTALL = 'Open Hive-Mac.dmg and double-click Hive. It installs in Applications and opens automatically.';

	// The visitor's system: Mac, Windows, and Android download directly in one click; iPhone/Linux open a short sheet.
	let os = $state('');
	onMount(() => {
		const p = navigator.platform || '';
		const ua = navigator.userAgent;
		os = /Android/.test(ua) ? 'android' : /iPhone|iPad|iPod/.test(ua) || (p === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'ios'
			: /Mac/.test(p) ? 'mac' : /Win/.test(p) ? 'windows' : /Linux/.test(p) ? 'linux' : '';
	});
	const direct = $derived(
		os === 'mac' ? { label: 'Download Hive for Mac', file: computers.mac.app! }
		: os === 'windows' ? { label: 'Download Hive for Windows', file: computers.windows.app! }
		: os === 'android' ? { label: 'Download Hive for Android', file: apk }
		: null
	);
	const phone = $derived(os === 'ios' ? 'iPhone' : os === 'android' ? 'Android' : '');
	const picks = $derived(os === 'ios' || os === 'linux');

	// One floating window: the question for this computer, or every download.
	let dialog: HTMLDialogElement;
	let view = $state<'pick' | 'all'>('pick');
	function open(v: 'pick' | 'all', section = '') {
		view = v;
		dialog.showModal();
		// Opened from a card on the page: start at that group, with keyboard focus there too rather than up at the close button.
		if (section) requestAnimationFrame(() => {
			const group = dialog.querySelector<HTMLElement>(`#${section}`);
			if (!group) return;
			group.tabIndex = -1;
			group.focus({ preventScroll: true });
			group.scrollIntoView({ block: 'start' });
		});
	}
	let copied = $state('');
	async function copy(text: string) {
		try {
			await navigator.clipboard.writeText(text);
			copied = text;
			setTimeout(() => (copied = ''), 2000);
		} catch {
			// The text is selectable; copying by hand still works.
		}
	}
</script>

<!-- A command or link to paste somewhere else, with a copy button that announces when it worked. -->
{#snippet copyable(text: string, label: string)}
	<div class="cmd">
		<code>{text}</code>
		<button type="button" class="btn btn-ghost btn-sm" onclick={() => copy(text)} aria-live="polite">{copied === text ? 'Copied' : label}</button>
	</div>
{/snippet}

<!-- Slide 1: the logo and name, what Hive does, and the download right under it. -->
<section id="hive" class="slide hive-hero scroll-mt-16">
	<header class="shell hero-inner" data-hero>
		<div class="hero-grid">
			<div class="hero-copy">
				<!-- The logo beside the name, as one lockup. -->
				<h1 class="title"><img class="hive-logo" src="/images/hive-icon.png" alt="" width="256" height="256" data-word /><span class="word" data-word>{project.title}</span></h1>
				<p class="goal" data-hero-after>{@html richHtml(project.goal)}</p>
			</div>

			<!-- Like most download pages: one centred column, one direct download right under the intro. -->
			<div class="get-panel" data-hero-after>
				<div class="get-hive">
					{#if direct}
						<a class="btn btn-red get-btn" href={builds + direct.file} download>
							{direct.label} <span aria-hidden="true">↓</span>
						</a>
					{:else}
						<button type="button" class="btn btn-red get-btn" onclick={() => open(picks ? 'pick' : 'all')} aria-haspopup="dialog">
							{os === 'linux' ? 'Install Hive Server on Linux' : phone ? `Get Hive for ${phone}` : 'Download Hive'} <span aria-hidden="true">↓</span>
						</button>
					{/if}
					<div class="get-more">
						<a class="store" href={builds + extension} download title="Browser extension for Chrome, Edge and Brave">
							<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={puzzle} /></svg>
							Extension
						</a>
						<a class="store" href={builds + apk} download title="Android app (Android 11 or newer)">
							<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M4.6 2.8a1.3 1.3 0 0 0-.6 1.1v16.2a1.3 1.3 0 0 0 .6 1.1L13.4 12 4.6 2.8Zm9.9 10.3 2.4 2.4-10.5 6 8.1-8.4Zm3.8-4.7 2.9 1.7a1.1 1.1 0 0 1 0 1.9l-2.9 1.7-2.6-2.7 2.6-2.6ZM6.4 2.5l10.5 6-2.4 2.4-8.1-8.4Z" /></svg>
							Android
						</a>
						<button type="button" class="store" onclick={() => open('pick')} title="Get Hive for iPhone">
							<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M16.4 12.6c0-2.3 1.9-3.4 2-3.5a4.3 4.3 0 0 0-3.4-1.8c-1.4-.2-2.8.8-3.5.8s-1.8-.8-3-.8a4.5 4.5 0 0 0-3.8 2.3c-1.6 2.8-.4 7 1.2 9.2.8 1.1 1.7 2.4 2.9 2.3 1.2 0 1.6-.7 3-.7s1.8.7 3 .7 2-1.1 2.8-2.2a9.6 9.6 0 0 0 1.2-2.6 4 4 0 0 1-2.4-3.7ZM14.2 5.8a4 4 0 0 0 .9-2.9 4.1 4.1 0 0 0-2.7 1.4 3.8 3.8 0 0 0-.9 2.8 3.4 3.4 0 0 0 2.7-1.3Z" /></svg>
							iPhone
						</button>
						<button type="button" class="show-all" onclick={() => open('all')}>All platforms &amp; 24/7 server</button>
					</div>
				</div>
			</div>
		</div>
	</header>

	<div class="cue" aria-hidden="true" data-cue>
		<span data-hero-after>
			<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6" /></svg>
		</span>
	</div>
</section>

<dialog bind:this={dialog} class="chooser" aria-labelledby={view === 'pick' && picks ? 'chooser-title' : undefined} aria-label={view === 'pick' && picks ? undefined : 'All downloads'} onclick={(e) => e.target === dialog && dialog.close()}>
	<div class="chooser-inner">
		<button type="button" class="close" onclick={() => dialog.close()} aria-label="Close">×</button>

		{#if view === 'pick' && os === 'linux'}
			<h2 id="chooser-title" class="chooser-title">Hive Server for Linux</h2>
			<p class="chooser-lede">{SERVER_NOTE} Run this one command in your terminal:</p>
			<div class="card option solo">
				<span class="option-name">Linux / cloud server</span>
				{@render copyable(linux, 'Copy command')}
			</div>
			<button type="button" class="show-all" onclick={() => (view = 'all')}>Show all downloads</button>
		{:else if view === 'pick'}
			<!-- Unified iPhone sheet: device-explicit 3-step SideStore flow for everyone. -->
			<h2 id="chooser-title" class="chooser-title">Hive for iPhone</h2>
			<ol class="ios-steps">
				<li class="card ios-step">
					<span class="ios-num">1</span>
					<div class="ios-body">
						<span class="ios-dev">On your computer (Mac / PC)</span>
						<strong>Use your computer to put SideStore on your iPhone</strong>
						<span>Open <a class="option-go" href="https://sidestore.io/" target="_blank" rel="noopener noreferrer">sidestore.io ↗</a> <strong>on your computer</strong> (not your iPhone), download <em>iloader</em>, plug your iPhone in with a USB cable, and let iloader install the <em>SideStore</em> app onto your iPhone. Unplug once done.</span>
					</div>
				</li>
				<li class="card ios-step">
					<span class="ios-num">2</span>
					<div class="ios-body">
						<span class="ios-dev">On your iPhone</span>
						<strong>Connect LocalDevVPN &amp; add Hive in SideStore</strong>
						<span>Install <em>LocalDevVPN</em> from the Apple App Store and turn it on. Then open <em>SideStore</em> on your iPhone, tap <em>Sources → +</em>, and paste this link:</span>
						{@render copyable(source, 'Copy link')}
					</div>
				</li>
				<li class="card ios-step">
					<span class="ios-num">3</span>
					<div class="ios-body">
						<span class="ios-dev">On your iPhone</span>
						<strong>Install Hive</strong>
						<span>Tap <em>Hive → Install</em> inside SideStore. If iOS asks, open <em>iPhone Settings → Privacy &amp; Security → Developer Mode</em>, turn it on, and restart your iPhone.</span>
					</div>
				</li>
			</ol>
			<div class="ios-foot">
				<button type="button" class="show-all" onclick={() => (view = 'all')}>Show all downloads</button>
			</div>
		{:else}
			<!-- Every download, starting with the one-download desktop app. -->

			<h3 class="group" id="dl-app">Desktop app <span>{APP_NOTE}</span></h3>
			<ul class="files" role="list">
				{#each ['mac', 'windows'] as const as k (k)}
					<li><a class="card file" class:mine={os === k} href={builds + computers[k].app} download>
						<span class="file-name">{computers[k].name}{#if os === k}<span class="mine-tag">This computer</span>{/if}</span>
						<span class="file-get">{computers[k].app} <span aria-hidden="true">↓</span></span>
					</a></li>
				{/each}
			</ul>
			<p class="hint">{MAC_INSTALL}</p>

			<h3 class="group" id="dl-browser">Browser extension <span>For Chrome, Edge and Brave. Hive for Safari comes inside the Mac and iPhone apps — turn it on in Safari's Extensions settings.</span></h3>
			<ul class="files" role="list">
				<li><a class="card file" href={builds + extension} download>
					<span class="file-name">Chrome, Edge, Brave</span>
					<span class="file-get">{extension} <span aria-hidden="true">↓</span></span>
				</a></li>
			</ul>

			<h3 class="group" id="dl-phone">Phones <span>Pair with your Hive Server using the peer-to-peer link under Settings — no VPN app or extra accounts needed.</span></h3>
			<ul class="files" role="list">
				<li><a class="card file" class:mine={os === 'android'} href={builds + apk} download>
					<span class="file-name">Android (11 or newer){#if os === 'android'}<span class="mine-tag">This phone</span>{/if}</span>
					<span class="file-get">{apk} <span aria-hidden="true">↓</span></span>
				</a></li>
				<li class="card file wide" class:mine={os === 'ios'}>
					<span class="file-name">iPhone (via SideStore){#if os === 'ios'}<span class="mine-tag">This iPhone</span>{/if}</span>
					<span class="option-note">1. Install <a class="option-go" href="https://sidestore.io/" target="_blank" rel="noopener noreferrer">SideStore ↗</a> once via USB (Mac/Windows/Linux). 2. In SideStore, tap <em>Sources → +</em> and paste Hive's link below. 3. Install Hive — refreshes itself over Wi-Fi.</span>
					{@render copyable(source, 'Copy source URL')}
					<a class="file-get" href={builds + ipa} download>{ipa} <span aria-hidden="true">↓</span></a>
				</li>
			</ul>
			<p class="hint">{DEV_MODE}</p>

			<h3 class="group" id="dl-server">Always-on 24/7 Server (optional) <span>{SERVER_NOTE}</span></h3>
			<ul class="files" role="list">
				<li class="card file wide" class:mine={os === 'linux'}>
					<span class="file-name">Linux or a cloud server{#if os === 'linux'}<span class="mine-tag">This computer</span>{/if}</span>
					{@render copyable(linux, 'Copy command')}
				</li>
				{#each ['mac', 'windows'] as const as k (k)}
					<li><a class="card file" href={builds + computers[k].server} download>
						<span class="file-name">{computers[k].name} (server only)</span>
						<span class="file-get">{computers[k].server} <span aria-hidden="true">↓</span></span>
					</a></li>
				{/each}
			</ul>
		{/if}
	</div>
</dialog>

<!-- Slide 2: where Hive runs. This computer by default, an old laptop at home for 24/7, and extras added locally. -->
<section class="slide hive-runs" aria-labelledby="runs-heading">
	<div class="shell">
		<h2 id="runs-heading" class="slide-title" data-reveal>Runs on your own Mac or PC</h2>
		<p class="lede" data-reveal>No cloud VM required. Hive works inside the browser you're already signed in to.</p>
		<ul class="runs" role="list" data-stagger>
			<li class="card run" data-reveal>
				<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="1.5" /><path d="M2 19h20" /></svg>
				<h3>Old laptop? Free 24/7 server.</h3>
				<p>Leave it plugged in on home <span class="whitespace-nowrap">Wi-Fi</span> and your agents keep working while your main laptop sleeps, without the <span class="whitespace-nowrap">anti-bot</span> and 2FA blocks that datacenter servers face.</p>
				<button type="button" class="run-go" onclick={() => open('all', 'dl-server')} aria-haspopup="dialog">Set it up <span aria-hidden="true">→</span></button>
			</li>
			<li class="card run" data-reveal>
				<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={puzzle} /></svg>
				<h3>Extensions and add-ons</h3>
				<p>The Safari extension is already built into the Mac and iPhone apps. Extras like NVIDIA Parakeet voice dictation or your own workflows install as local <span class="whitespace-nowrap">add-ons</span>, keeping Hive itself light.</p>
				<a class="run-go" href={builds + extension} download>Chrome &amp; Edge extension <span aria-hidden="true">↓</span></a>
			</li>
		</ul>
	</div>
</section>

<!-- Slide 3: this semester's plan. -->
{#if project.semester?.length}
	<section class="slide hive-plan" aria-labelledby="plan-heading">
		<div class="shell">
			<h2 id="plan-heading" class="slide-title" data-reveal>{project.semesterLabel}</h2>
			<ol class="points" role="list" data-stagger>
				{#each project.semester as point, i (i)}
					<li class="card point" data-reveal>
						<span class="num" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
						<p>{point}</p>
					</li>
				{/each}
			</ol>
			<a class="repo" href={project.repoHref} target="_blank" rel="noopener noreferrer" data-reveal>
				{project.repoCta} <span aria-hidden="true">↗</span><span class="sr-only"> (opens in a new tab)</span>
			</a>
		</div>
	</section>
{/if}

<style>
	/* ---- download window ---- */
	.chooser {
		width: min(100% - 2rem, 50rem);
		max-height: min(100% - 2rem, 48rem);
		margin: auto;
		padding: 0;
		border: 1px solid var(--line-strong);
		border-radius: var(--r-lg);
		background: var(--bg);
		color: var(--fg);
		box-shadow: var(--shadow-lift);
	}
	.chooser::backdrop { background: rgb(0 0 0 / 0.6); backdrop-filter: blur(4px); }
	.chooser-inner { position: relative; padding: clamp(1.25rem, 3vw, 2rem); }
	.close { position: absolute; top: 0.75rem; right: 0.75rem; width: 2.4rem; height: 2.4rem; border-radius: 999px; font-size: 1.6rem; line-height: 1; color: var(--muted); }
	.close:hover, .close:focus-visible { color: var(--fg); background: var(--surface-2); }
	.chooser-title { padding-right: 2.5rem; font-family: var(--font-sans); font-size: clamp(1.6rem, 4vw, 2.2rem); font-weight: 900; letter-spacing: -0.03em; line-height: 1.1; }
	.chooser-lede { margin-top: 0.5rem; max-width: 40rem; font-size: 1.05rem; line-height: 1.55; text-wrap: balance; color: var(--muted); }
	.ios-steps { display: grid; gap: 0.7rem; margin-top: 1.1rem; list-style: none; padding: 0; }
	.ios-step { display: flex; align-items: flex-start; gap: 0.85rem; padding: 0.95rem 1.1rem; }
	.ios-num { flex: none; width: 1.7rem; height: 1.7rem; display: grid; place-items: center; border-radius: 999px; background: var(--accent-surface); border: 1px solid var(--accent-border); font-family: var(--font-sans); font-size: 0.85rem; font-weight: 800; color: var(--accent); }
	.ios-body { display: flex; flex-direction: column; gap: 0.3rem; min-width: 0; flex: 1; font-size: 0.96rem; line-height: 1.45; color: var(--muted); }
	.ios-dev { font-family: var(--font-sans); font-size: 0.72rem; font-weight: 800; letter-spacing: 0.06em; text-transform: uppercase; color: var(--accent); }
	.ios-body strong { font-family: var(--font-sans); font-size: 1.05rem; font-weight: 800; color: var(--fg); }
	.ios-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem; margin-top: 1rem; }
	.ios-foot .show-all { margin: 0; }
	.option.solo { margin-top: 1.25rem; }
	.option-name { font-family: var(--font-sans); font-size: clamp(1.4rem, 3vw, 1.75rem); font-weight: 900; letter-spacing: -0.03em; }
	.option-note { flex: 1; font-size: 1rem; line-height: 1.5; text-wrap: balance; color: var(--muted); }
	.option-go { margin-top: 0.3rem; font-family: var(--font-sans); font-weight: 700; color: var(--accent); }
	.hint { margin-top: 1rem; font-size: 0.95rem; line-height: 1.5; text-wrap: balance; color: var(--muted); }
	.chooser .show-all { margin: 1rem 0 0; }
	.group { margin-top: 1.6rem; font-family: var(--font-sans); font-size: 1.25rem; font-weight: 900; letter-spacing: -0.02em; scroll-margin-top: 1rem; }
	/* A heading only takes focus when a card opens the window at it; it isn't something to press. */
	.group:focus { outline: none; }
	.group:first-of-type { margin-top: 0; padding-right: 2.5rem; }
	.group span { display: block; margin-top: 0.25rem; font-family: var(--font-body, inherit); font-size: 0.95rem; font-weight: 400; letter-spacing: 0; line-height: 1.5; text-wrap: balance; color: var(--muted); }
	.files { display: grid; gap: 0.65rem; margin-top: 0.75rem; list-style: none; padding: 0; }
	@media (min-width: 560px) { .files { grid-template-columns: 1fr 1fr; } .files .wide { grid-column: 1 / -1; } }
	.file { display: flex; flex-direction: column; align-items: flex-start; gap: 0.35rem; height: 100%; padding: 0.95rem 1.15rem; border-radius: var(--r); transition: border-color 0.2s ease; }
	a.file:hover, a.file:focus-visible { border-color: var(--accent); }
	.file.mine { background: linear-gradient(140deg, var(--accent-surface), var(--surface) 70%); border-color: var(--accent-border); }
	.file-name { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; font-family: var(--font-sans); font-size: 1.1rem; font-weight: 800; letter-spacing: -0.02em; }
	.mine-tag { font-size: 0.7rem; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); }
	.file-get { font-family: var(--font-sans); font-size: 0.95rem; font-weight: 700; color: var(--accent); overflow-wrap: anywhere; }
	.cmd { display: flex; flex-direction: column; align-items: flex-start; gap: 0.6rem; width: 100%; margin-top: 0.25rem; }
	.cmd code { display: block; width: 100%; padding: 0.6rem 0.8rem; border-radius: 0.5rem; background: var(--bg); color: var(--fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85rem; overflow-wrap: anywhere; user-select: all; }

	/* ---- slide 1 ---- */
	.hive-hero { overflow: clip; }
	.hero-inner { transform-origin: 50% 40%; }
	.title {
		margin-top: 0.25rem;
		font-family: var(--font-sans);
		font-size: clamp(4.5rem, min(21vw, 24svh), 13rem);
		font-weight: 900;
		line-height: 0.88;
		letter-spacing: -0.05em;
		text-transform: uppercase;
		color: var(--fg);
	}
	.word { display: inline-block; }
	.goal {
		margin-top: clamp(1rem, 3.5svh, 2rem);
		max-width: 58rem;
		font-family: var(--font-sans);
		font-size: clamp(1.3rem, min(2.5vw, 4.2svh), 2.1rem);
		font-weight: 500;
		line-height: 1.3;
		letter-spacing: -0.015em;
		color: var(--fg);
	}
	.goal :global(strong) { font-weight: 800; }
	/* One centred column, the way Raycast, Linear and Notion lay out their download pages: name, what it does,
	   then the download right under it, with the other platforms small beneath. */
	.hero-grid { display: flex; flex-direction: column; align-items: center; text-align: center; }
	.hero-copy { display: flex; flex-direction: column; align-items: center; min-width: 0; }
	/* Even line lengths at every width, so the last line is never a few stray words. */
	.hero-copy .goal { max-width: 50rem; text-wrap: balance; }
	/* Name, line and download all fit above the scroll arrow, even on a short laptop screen. */
	.hero-copy .title { display: flex; align-items: center; justify-content: center; gap: 0.12em; font-size: clamp(4rem, min(18vw, 22svh), 13rem); }
	.hero-copy .goal { font-size: clamp(1.3rem, min(2.5vw, 3.6svh), 2.1rem); }
	/* The icon is drawn with padding around its tile, so it sits a little taller than the letters. */
	.hive-logo { width: 1em; height: 1em; flex: none; filter: drop-shadow(0 14px 28px rgb(240 180 58 / 0.18)); }
	.title { transform-origin: 50% 50%; }
	.get-panel { margin-top: clamp(1.5rem, 4.5svh, 2.75rem); }
	.get-hive { display: flex; flex-direction: column; align-items: center; gap: 1rem; }
	.get-hive .get-more { justify-content: center; }
	.get-btn { min-height: 3.5rem; padding-inline: 1.9rem; font-size: 1.15rem; }
	.get-more { display: flex; flex-wrap: wrap; align-items: center; gap: 0.45rem; }
	.store { display: inline-flex; align-items: center; gap: 0.4rem; height: 2.1rem; padding: 0 0.75rem; border-radius: 999px; border: 1.5px solid var(--line-strong); font-family: var(--font-sans); font-size: 0.85rem; font-weight: 700; color: var(--fg); transition: border-color 0.2s ease; }
	a.store:hover, a.store:focus-visible, button.store:hover, button.store:focus-visible { border-color: var(--fg); }
	.show-all { margin-left: 0.35rem; font-family: var(--font-sans); font-weight: 700; color: var(--accent); }
	.show-all:hover, .show-all:focus-visible, a.option-go:hover, a.option-go:focus-visible, a.file-get:hover, a.file-get:focus-visible, .run-go:hover, .run-go:focus-visible { text-decoration: underline; text-underline-offset: 3px; }
	.cue {
		position: absolute;
		inset-inline: 0;
		bottom: clamp(0.75rem, 4svh, 2rem);
		width: fit-content;
		margin-inline: auto;
		color: var(--muted);
	}
	.cue span { display: block; animation: nudge 2.4s ease-in-out infinite; }
	@keyframes nudge {
		0%, 100% { transform: translateY(0); opacity: 0.6; }
		50% { transform: translateY(6px); opacity: 1; }
	}

	/* ---- slide 2: where Hive runs ---- */
	.lede { margin-top: clamp(0.6rem, 2svh, 1.1rem); max-width: 48rem; font-size: clamp(1rem, min(1.5vw, 2.6svh), 1.25rem); line-height: 1.55; text-wrap: balance; color: var(--muted); }
	.runs {
		display: grid;
		gap: clamp(0.75rem, 1.6svh, 1rem);
		margin-top: clamp(1.1rem, 3.5svh, 2.25rem);
		list-style: none;
		padding: 0;
	}
	@media (min-width: 700px) { .runs { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
	.run {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		gap: clamp(0.5rem, 1.6svh, 1rem);
		min-width: 0;
		padding: clamp(1.1rem, min(2vw, 3.2svh), 1.75rem);
	}
	.run svg { flex: none; color: var(--accent); }
	.run h3 { font-family: var(--font-sans); font-size: clamp(1.4rem, min(2.4vw, 4svh), 1.75rem); font-weight: 900; letter-spacing: -0.03em; }
	/* The text fills the card, so both links sit on the same line at the bottom. */
	.run p { flex: 1; font-size: clamp(1rem, min(1.4vw, 2.5svh), 1.15rem); line-height: 1.5; text-wrap: balance; color: var(--muted); }
	.run-go { font-family: var(--font-sans); font-weight: 700; color: var(--accent); }

	/* ---- plan slide ---- */
	.points {
		display: grid;
		gap: clamp(0.75rem, 1.6svh, 1rem);
		margin-top: clamp(1.1rem, 3.5svh, 2.25rem);
		list-style: none;
		padding: 0;
	}
	@media (min-width: 700px) { .points { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
	.point {
		display: flex;
		flex-direction: column;
		gap: clamp(0.5rem, 1.6svh, 1rem);
		min-width: 0;
		padding: clamp(1.1rem, min(2vw, 3.2svh), 1.75rem);
	}
	/* The first card on a slide is lifted a little: the semester's lead goal, and the 24/7 laptop callout. */
	.point:first-child, .run:first-child { background: linear-gradient(180deg, color-mix(in oklab, var(--surface-2) 55%, var(--surface)), var(--surface) 45%); border-color: var(--line); }
	.num {
		font-family: var(--font-sans);
		font-size: clamp(1.9rem, min(3.4vw, 6svh), 3.1rem);
		font-weight: 900;
		line-height: 0.85;
		letter-spacing: -0.05em;
		font-variant-numeric: tabular-nums;
		color: var(--accent);
	}
	.point p { font-size: clamp(1rem, min(1.4vw, 2.5svh), 1.25rem); line-height: 1.5; text-wrap: balance; color: var(--fg); }
	.repo { display: inline-block; margin-top: clamp(0.9rem, 2.4svh, 1.4rem); font-family: var(--font-sans); font-size: 1.05rem; font-weight: 700; color: var(--accent); }
	.repo:hover, .repo:focus-visible { text-decoration: underline; text-underline-offset: 3px; }

	@media (prefers-reduced-motion: reduce) {
		.cue span { animation: none; }
	}
</style>
