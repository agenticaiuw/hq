<script lang="ts">
	import {
		meetMediaUrl,
		parseSlideMeta,
		safeEmbedUrl,
		xEmbedUrl,
		xTweetId,
		sanitizeArticleHtml,
		type DeckSyncState,
		type MeetingSlide
	} from '$lib/meet';

	let {
		meetingId,
		slide,
		guestToken = '',
		deck,
		isPresenter = false,
		followSync = true,
		onScroll,
		onVideoSync
	}: {
		meetingId: number;
		slide: MeetingSlide;
		guestToken?: string;
		deck: DeckSyncState;
		isPresenter?: boolean;
		followSync?: boolean;
		onScroll?: (ratio: number) => void;
		onVideoSync?: (videoTime: number, playing: boolean) => void;
	} = $props();

	let articleEl = $state<HTMLElement | null>(null);
	let videoEl = $state<HTMLVideoElement | null>(null);
	let scrollThrottle: ReturnType<typeof setTimeout> | null = null;
	let applyingRemoteScroll = false;
	let applyingRemoteVideo = false;
	let scrollPct = $state(0);

	const meta = $derived(parseSlideMeta(slide.meta_json));
	const mediaSrc = $derived(meetMediaUrl(meetingId, slide.media_key, guestToken));
	const posterSrc = $derived(meetMediaUrl(meetingId, slide.poster_key, guestToken));
	const embedSrc = $derived(slide.kind === 'embed' ? safeEmbedUrl(slide.source_url) : slide.kind === 'video' && !mediaSrc ? safeEmbedUrl(slide.source_url) : null);
	const soloTweetId = $derived(xTweetId(slide.source_url));
	const xEmbeds = $derived((meta.xUrls ?? []).map((u) => ({ url: u, id: xTweetId(u) })).filter((x): x is { url: string; id: string } => !!x.id));

	let twttrReady: Promise<any> | null = null;
	function loadTwttr(): Promise<any> {
		if (typeof window === 'undefined') return Promise.resolve(null);
		const w = window as any;
		if (w.twttr?.widgets?.createTweet) return Promise.resolve(w.twttr);
		if (!twttrReady) {
			twttrReady = new Promise((resolve) => {
				const existing = document.querySelector('script[src*="platform.twitter.com/widgets.js"]');
				const done = () => resolve((window as any).twttr ?? null);
				if (existing) {
					const iv = setInterval(() => { if ((window as any).twttr?.widgets?.createTweet) { clearInterval(iv); done(); } }, 80);
					setTimeout(() => { clearInterval(iv); done(); }, 6000);
					return;
				}
				const sc = document.createElement('script');
				sc.src = 'https://platform.twitter.com/widgets.js';
				sc.async = true;
				sc.onload = () => {
					const iv = setInterval(() => { if ((window as any).twttr?.widgets?.createTweet) { clearInterval(iv); done(); } }, 60);
					setTimeout(() => { clearInterval(iv); done(); }, 6000);
				};
				sc.onerror = () => resolve(null);
				document.head.appendChild(sc);
			});
		}
		return twttrReady;
	}

	function renderTweet(node: HTMLElement, tweetId: string) {
		let destroyed = false;
		async function mount(id: string) {
			node.innerHTML = '<div class="x-loading">Loading X post…</div>';
			const twttr = await loadTwttr();
			if (destroyed) return;
			node.innerHTML = '';
			if (twttr?.widgets?.createTweet) {
				await twttr.widgets.createTweet(id, node, { theme: 'dark', dnt: true, align: 'center', width: 550, conversation: 'none' });
			} else {
				const ifr = document.createElement('iframe');
				ifr.className = 'x-iframe';
				ifr.src = `https://platform.twitter.com/embed/Tweet.html?id=${id}&theme=dark&dnt=true`;
				ifr.title = 'X post';
				ifr.allow = 'fullscreen; autoplay; clipboard-write; encrypted-media; picture-in-picture';
				node.appendChild(ifr);
			}
		}
		void mount(tweetId);
		return {
			update(nextId: string) { if (nextId !== tweetId) { tweetId = nextId; void mount(nextId); } },
			destroy() { destroyed = true; node.innerHTML = ''; }
		};
	}


	const safeBody = $derived.by(() => {
		let html = sanitizeArticleHtml(slide.body_html || '');
		if (guestToken) {
			html = html.replace(/(src="\/meet\/\d+\/media\/[^"?]+)(")/g, `$1?k=${encodeURIComponent(guestToken)}$2`);
		}
		return html;
	});

	function handleArticleScroll() {
		if (!articleEl) return;
		const max = Math.max(1, articleEl.scrollHeight - articleEl.clientHeight);
		const ratio = Math.min(1, Math.max(0, articleEl.scrollTop / max));
		scrollPct = Math.round(ratio * 100);
		if (applyingRemoteScroll || !isPresenter || !onScroll) return;
		if (scrollThrottle) return;
		scrollThrottle = setTimeout(() => {
			scrollThrottle = null;
			if (!articleEl) return;
			const m = Math.max(1, articleEl.scrollHeight - articleEl.clientHeight);
			const r = Math.min(1, Math.max(0, articleEl.scrollTop / m));
			onScroll(Number(r.toFixed(4)));
		}, 75);
	}

	// Sync remote scroll position cleanly for viewers.
	$effect(() => {
		const ratio = deck.scrollRatio;
		const _slideId = slide.id;
		if (!articleEl) return;
		if (isPresenter) return;
		if (!followSync) return;
		const max = Math.max(0, articleEl.scrollHeight - articleEl.clientHeight);
		const target = Math.round(max * ratio);
		if (Math.abs(articleEl.scrollTop - target) < 4) return;
		applyingRemoteScroll = true;
		articleEl.scrollTo({ top: target, behavior: 'smooth' });
		scrollPct = Math.round(ratio * 100);
		setTimeout(() => (applyingRemoteScroll = false), 220);
	});

	// Reset scroll to top on slide change for presenter.
	$effect(() => {
		const _slideId = slide.id;
		if (articleEl && isPresenter) {
			articleEl.scrollTop = 0;
			scrollPct = 0;
		}
	});

	// Sync remote HTML5 video play/pause/seek for viewers.
	$effect(() => {
		const playing = deck.videoPlaying;
		const t = deck.videoTime;
		const _slideId = slide.id;
		if (!videoEl || isPresenter || !followSync) return;
		applyingRemoteVideo = true;
		if (Math.abs(videoEl.currentTime - t) > 1.2) {
			try { videoEl.currentTime = t; } catch {}
		}
		if (playing && videoEl.paused) {
			videoEl.play().catch(() => {});
		} else if (!playing && !videoEl.paused) {
			videoEl.pause();
		}
		setTimeout(() => (applyingRemoteVideo = false), 200);
	});

	function emitVideo(playing: boolean) {
		if (applyingRemoteVideo || !isPresenter || !videoEl || !onVideoSync) return;
		onVideoSync(Number((videoEl.currentTime || 0).toFixed(2)), playing);
	}
</script>

<div class="slide-frame kind-{slide.kind}">
	{#if slide.kind === 'title'}
		<div class="slide-title-wrap" class:has-media={!!mediaSrc}>
			<div class="slide-title-copy">
				{#if meta.eyebrow}<div class="slide-eyebrow">{meta.eyebrow}</div>{/if}
				<h2 class="slide-h1">{slide.title}</h2>
				{#if slide.subtitle}<p class="slide-sub">{slide.subtitle}</p>{/if}
				{#if meta.bullets?.length}
					<ul class="slide-bullets">
						{#each meta.bullets as b}<li>{b}</li>{/each}
					</ul>
				{/if}
				{#if safeBody}<div class="slide-rich">{@html safeBody}</div>{/if}
			</div>
			{#if mediaSrc}
				<div class="slide-title-media">
					{#if slide.media_type.startsWith('video/')}
						<video src={mediaSrc} poster={posterSrc || undefined} autoplay muted loop playsinline></video>
					{:else}
						<img src={mediaSrc} alt={slide.title} />
					{/if}
				</div>
			{/if}
		</div>

	{:else if slide.kind === 'article'}
		<div class="article-shell">
			<header class="article-head">
				<div class="article-source-row">
					{#if slide.source_label}<span class="article-source">{slide.source_label}</span>{/if}
					{#if meta.publishedAt}<span class="article-date">{meta.publishedAt}</span>{/if}
					{#if meta.author}<span class="article-date">{meta.author}</span>{/if}
					{#if slide.source_url}
						<a class="article-ext" href={slide.source_url} target="_blank" rel="noopener noreferrer">Source ↗</a>
					{/if}
					<span class="article-progress-num" aria-hidden="true">{scrollPct}%</span>
				</div>
				<div class="article-progress-track"><div class="article-progress-fill" style="width:{scrollPct}%"></div></div>
			</header>
			<div class="article-scroll" bind:this={articleEl} onscroll={handleArticleScroll}>
				<article class="article-doc">
					<h1 class="article-title">{slide.title}</h1>
					{#if slide.subtitle}<p class="article-deck">{slide.subtitle}</p>{/if}
					{#if mediaSrc && !safeBody.includes(mediaSrc)}
						<figure class="article-hero">
							<img src={mediaSrc} alt={slide.title} />
						</figure>
					{/if}
					<div class="article-body">{@html safeBody}</div>
				</article>
			</div>
		</div>

	{:else if slide.kind === 'video'}
		<div class="video-slide" class:has-notes={!!(meta.bullets?.length || slide.subtitle || safeBody)}>
			<div class="video-player-box">
				{#if mediaSrc}
					<!-- svelte-ignore a11y_media_has_caption -->
					<video
						bind:this={videoEl}
						class="slide-video"
						src={mediaSrc}
						poster={posterSrc || undefined}
						controls
						playsinline
						preload="metadata"
						onplay={() => emitVideo(true)}
						onpause={() => emitVideo(false)}
						onseeked={() => emitVideo(!videoEl?.paused)}
					></video>
				{:else if embedSrc}
					<iframe
						class="slide-iframe"
						src={embedSrc}
						title={slide.title || 'Video'}
						allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
						allowfullscreen
					></iframe>
				{:else}
					<div class="slide-empty">No video attached.</div>
				{/if}
				{#if slide.source_url}
					<a class="source-corner" href={slide.source_url} target="_blank" rel="noopener noreferrer">{slide.source_label || 'Source'} ↗</a>
				{/if}
			</div>
		</div>

	{:else if slide.kind === 'image'}
		<div class="image-slide" class:has-x={xEmbeds.length > 0}>
			<div class="image-canvas">
				{#if mediaSrc}
					<img src={mediaSrc} alt={slide.title} />
				{:else}
					<div class="slide-empty">No image attached.</div>
				{/if}
				{#if slide.source_url}
					<a class="source-corner" href={slide.source_url} target="_blank" rel="noopener noreferrer">{slide.source_label || 'Source'} ↗</a>
				{/if}
			</div>
			{#if xEmbeds.length}
				<div class="x-feed-pane">
					{#each xEmbeds as x (x.id)}
						<div class="x-tweet-mount" use:renderTweet={x.id}></div>
					{/each}
				</div>
			{/if}
		</div>

	{:else if slide.kind === 'embed'}
		<div class="embed-slide" class:is-x={!!soloTweetId}>
			{#if embedSrc}
				{#if soloTweetId}
					<div class="x-solo-wrap">
						<div class="x-tweet-mount" use:renderTweet={soloTweetId}></div>
					</div>
				{:else}
					<iframe
						class="slide-iframe"
						src={embedSrc}
						title={slide.title || 'Embedded content'}
						sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-presentation"
						allow="fullscreen; autoplay; clipboard-write"
						allowfullscreen
					></iframe>
				{/if}
				{#if slide.source_url}
					<a class="source-corner" href={slide.source_url} target="_blank" rel="noopener noreferrer">{slide.source_label || 'Source'} ↗</a>
				{/if}
			{:else}
				<div class="slide-empty">Invalid embed URL.</div>
			{/if}
		</div>
	{/if}
</div>

<style>
	.slide-frame {
		width: 100%;
		height: 100%;
		min-height: 0;
		background: #141210;
		color: var(--fg);
		border-radius: 14px;
		overflow: hidden;
		display: flex;
		flex-direction: column;
	}

	/* Title slide */
	.slide-title-wrap {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 28px;
		align-items: center;
		padding: clamp(28px, 4.5vw, 56px);
		overflow-y: auto;
	}
	.slide-title-wrap.has-media {
		grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
	}
	.slide-eyebrow {
		font: 600 0.78rem/1.2 var(--sans);
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--accent);
		margin-bottom: 12px;
	}
	.slide-eyebrow.inline { margin-bottom: 0; }
	.slide-h1 {
		font-family: var(--display);
		font-size: clamp(1.8rem, 3.2vw, 2.9rem);
		line-height: 1.16;
		color: var(--fg);
		margin: 0 0 14px;
	}
	.slide-sub {
		font-size: clamp(1rem, 1.35vw, 1.18rem);
		color: var(--muted);
		line-height: 1.55;
		margin: 0 0 20px;
		max-width: 58ch;
	}
	.slide-bullets {
		margin: 0;
		padding: 0;
		list-style: none;
		display: grid;
		gap: 10px;
	}
	.slide-bullets li {
		position: relative;
		padding-left: 18px;
		font-size: 1rem;
		line-height: 1.5;
		color: var(--fg);
	}
	.slide-bullets li::before {
		content: '';
		position: absolute;
		left: 0;
		top: 0.62em;
		width: 6px;
		height: 6px;
		border-radius: 999px;
		background: var(--accent);
	}
	.slide-title-media {
		border-radius: 14px;
		overflow: hidden;
		border: 1px solid var(--line);
		background: #0b0a09;
	}
	.slide-title-media img,
	.slide-title-media video {
		display: block;
		width: 100%;
		height: auto;
		max-height: 62vh;
		object-fit: cover;
	}

	/* Scrollable Article Reader slide */
	.article-shell {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.article-head {
		flex: none;
		background: #191614;
		border-bottom: 1px solid var(--line);
	}
	.article-source-row {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 10px 22px;
		font-size: 0.82rem;
	}
	.article-source {
		font-weight: 600;
		color: var(--fg);
	}
	.article-date { color: var(--muted); }
	.article-ext {
		margin-left: auto;
		color: var(--muted);
		text-decoration: none;
		font-size: 0.78rem;
		padding: 3px 10px;
		border-radius: 999px;
		border: 1px solid var(--line);
		white-space: nowrap;
		flex-shrink: 0;
	}
	.article-ext:hover { color: var(--fg); border-color: var(--line-strong); }
	.article-progress-num {
		font: 500 0.75rem/1 var(--mono);
		color: var(--faint);
		min-width: 34px;
		text-align: right;
	}
	.article-progress-track {
		height: 2px;
		background: rgba(255, 255, 255, 0.06);
	}
	.article-progress-fill {
		height: 100%;
		background: var(--accent);
		transition: width 80ms linear;
	}
	.article-scroll {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		scroll-behavior: auto;
		padding: clamp(22px, 3vw, 38px) clamp(20px, 5vw, 64px) 44px;
	}
	.article-doc {
		max-width: 780px;
		margin: 0 auto;
	}
	.article-title {
		font-family: var(--display);
		font-size: clamp(1.65rem, 2.7vw, 2.35rem);
		line-height: 1.2;
		margin: 0 0 12px;
		color: var(--fg);
	}
	.article-deck {
		font-size: 1.12rem;
		line-height: 1.55;
		color: var(--muted);
		margin: 0 0 24px;
	}
	.article-hero {
		margin: 0 0 28px;
		border-radius: 12px;
		overflow: hidden;
		border: 1px solid var(--line);
		background: #0c0b0a;
	}
	.article-hero img { display: block; width: 100%; height: auto; }

	.article-body :global(h2) {
		font-family: var(--display);
		font-size: 1.42rem;
		margin: 30px 0 10px;
		color: var(--fg);
	}
	.article-body :global(h3) {
		font-family: var(--display);
		font-size: 1.14rem;
		margin: 22px 0 8px;
		color: var(--fg);
	}
	.article-body :global(p) {
		font-size: 1.03rem;
		line-height: 1.72;
		color: #e6dfd5;
		margin: 0 0 16px;
	}
	.article-body :global(ul),
	.article-body :global(ol) {
		margin: 0 0 18px;
		padding-left: 22px;
		color: #e6dfd5;
		line-height: 1.68;
	}
	.article-body :global(li) { margin-bottom: 6px; }
	.article-body :global(blockquote) {
		margin: 20px 0;
		padding: 12px 18px;
		border-left: 3px solid var(--accent);
		background: rgba(255, 255, 255, 0.03);
		border-radius: 0 10px 10px 0;
		color: var(--fg);
	}
	.article-body :global(figure) {
		margin: 24px 0;
		border-radius: 12px;
		overflow: hidden;
		border: 1px solid var(--line);
		background: #0c0b0a;
	}
	.article-body :global(img),
	.article-body :global(video) {
		display: block;
		width: 100%;
		max-height: 62vh;
		object-fit: contain;
		background: #0b0a09;
	}
	.article-body :global(figcaption) {
		padding: 8px 14px;
		font-size: 0.84rem;
		color: var(--muted);
		border-top: 1px solid var(--line);
	}
	.article-body :global(.callout) {
		margin: 20px 0;
		padding: 14px 18px;
		border-radius: 12px;
		background: rgba(255, 107, 95, 0.08);
		border: 1px solid rgba(255, 107, 95, 0.25);
	}
	.article-body :global(.stat-grid) {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
		gap: 10px;
		margin: 18px 0 22px;
	}
	.article-body :global(.stat-card) {
		padding: 12px 14px;
		border-radius: 10px;
		background: #1c1916;
		border: 1px solid var(--line);
		font-size: 0.9rem;
	}
	.article-body :global(a) { color: var(--accent); }
	.article-body :global(table) {
		width: 100%;
		border-collapse: collapse;
		margin: 18px 0;
		font-size: 0.92rem;
	}
	.article-body :global(th),
	.article-body :global(td) {
		text-align: left;
		padding: 8px 10px;
		border-bottom: 1px solid var(--line);
	}
	.article-body :global(th) { color: var(--muted); font-weight: 600; }

	/* Video slide */
	.video-slide {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.video-player-box {
		flex: 1;
		min-height: 0;
		background: #080706;
		display: flex;
		align-items: center;
		justify-content: center;
		position: relative;
	}
	.slide-video {
		width: 100%;
		height: 100%;
		max-height: 100%;
		object-fit: contain;
		background: #080706;
	}
	.slide-iframe {
		width: 100%;
		height: 100%;
		border: 0;
		background: #080706;
	}
	.video-meta-bar {
		flex: none;
		padding: 12px 20px 14px;
		background: #191614;
		border-top: 1px solid var(--line);
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.video-meta-head {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
	}
	.video-meta-head h3,
	.image-caption-bar h3 {
		font-size: 1rem;
		margin: 0;
		color: var(--fg);
	}
	.video-sub {
		margin: 0;
		font-size: 0.88rem;
		color: var(--muted);
	}
	.video-points {
		margin: 2px 0 0;
		padding: 0;
		list-style: none;
		display: flex;
		flex-wrap: wrap;
		gap: 6px 18px;
		font-size: 0.85rem;
		color: #e4ddd3;
	}
	.video-points li::before {
		content: '· ';
		color: var(--accent);
		font-weight: 700;
	}

	/* Image slide */
	.image-slide {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.image-canvas {
		flex: 1;
		min-height: 0;
		background: #0c0b0a;
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 14px;
		overflow: hidden;
	}
	.image-canvas img {
		max-width: 100%;
		max-height: 100%;
		object-fit: contain;
		border-radius: 8px;
	}
	.image-caption-bar {
		flex: none;
		padding: 12px 20px;
		background: #191614;
		border-top: 1px solid var(--line);
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.embed-slide {
		flex: 1;
		min-height: 0;
		display: flex;
	}
	.slide-empty {
		margin: auto;
		color: var(--muted);
		font-size: 0.92rem;
	}

	@media (max-width: 820px) {
		.slide-title-wrap.has-media { grid-template-columns: 1fr; }
		.article-scroll { padding: 16px 16px 32px; }
		.article-date { display: none; }
		.article-source-row { padding: 9px 14px; gap: 8px; }
	}

	.video-player-box, .image-canvas { position: relative; }
	.source-corner {
		position: absolute;
		top: 12px;
		right: 12px;
		z-index: 4;
		background: rgba(12, 11, 10, 0.72);
		backdrop-filter: blur(8px);
		border: 1px solid rgba(255, 255, 255, 0.14);
		color: #e4e4e7;
		text-decoration: none;
		font: 500 0.76rem/1 var(--sans);
		padding: 6px 10px;
		border-radius: 999px;
	}
	.source-corner:hover { background: rgba(20, 18, 16, 0.92); color: #fff; }

	.image-slide.has-x {
		display: grid;
		grid-template-columns: minmax(0, 1fr) minmax(320px, 520px);
		gap: 0;
		height: 100%;
		min-height: 0;
	}
	.x-feed-pane {
		height: 100%;
		min-height: 0;
		overflow-y: auto;
		background: #0d0c0b;
		border-left: 1px solid var(--line);
		padding: 16px;
		display: flex;
		flex-direction: column;
		gap: 14px;
		align-items: center;
	}
	.x-tweet-mount { width: 100%; max-width: 550px; flex: 0 0 auto; }
	.x-tweet-mount :global(.twitter-tweet) { width: 100% !important; max-width: 550px !important; margin: 0 auto !important; }
	.x-tweet-mount :global(iframe) { width: 100% !important; min-height: 420px; }
	.x-tweet-mount :global(.x-loading) { padding: 24px; text-align: center; color: var(--muted); font-size: 0.85rem; }
	.x-iframe {
		width: 100%;
		height: 540px;
		border: 0;
		display: block;
		background: transparent;
	}
	.embed-slide { position: relative; }
	.embed-slide.is-x {
		display: flex;
		align-items: flex-start;
		justify-content: center;
		overflow-y: auto;
		padding: 20px;
		background: #0d0c0b;
	}
	.x-solo-wrap {
		width: min(560px, 100%);
		min-height: 620px;
	}
	.x-iframe.is-solo {
		height: min(760px, calc(100vh - 150px));
		min-height: 560px;
		border-radius: 12px;
	}
	@media (max-width: 960px) {
		.image-slide.has-x { grid-template-columns: 1fr; grid-template-rows: minmax(0, 0.8fr) minmax(0, 1.2fr); }
		.x-feed-pane { border-left: 0; border-top: 1px solid var(--line); }
	}
</style>
