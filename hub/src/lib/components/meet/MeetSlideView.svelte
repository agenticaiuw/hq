<script lang="ts">
	import {
		meetMediaUrl,
		parseSlideMeta,
		safeEmbedUrl,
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
			</div>
			<div class="video-meta-bar">
				<div class="video-meta-head">
					<h3>{slide.title}</h3>
					{#if slide.source_url}<a class="article-ext" href={slide.source_url} target="_blank" rel="noopener noreferrer">Source ↗</a>{/if}
				</div>
				{#if slide.subtitle}<p class="video-sub">{slide.subtitle}</p>{/if}
			</div>
		</div>

	{:else if slide.kind === 'image'}
		<div class="image-slide">
			<div class="image-canvas">
				{#if mediaSrc}
					<img src={mediaSrc} alt={slide.title} />
				{:else}
					<div class="slide-empty">No image attached.</div>
				{/if}
			</div>
			{#if slide.title || slide.subtitle || meta.bullets?.length}
				<div class="image-caption-bar">
					<div>
						<h3>{slide.title}</h3>
						{#if slide.subtitle}<p class="video-sub">{slide.subtitle}</p>{/if}
					</div>
					{#if meta.bullets?.length}
						<ul class="video-points">
							{#each meta.bullets as b}<li>{b}</li>{/each}
						</ul>
					{/if}
				</div>
			{/if}
		</div>

	{:else if slide.kind === 'embed'}
		<div class="embed-slide">
			{#if embedSrc}
				<iframe
					class="slide-iframe"
					src={embedSrc}
					title={slide.title || 'Embedded content'}
					sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-presentation"
					allow="fullscreen; autoplay; clipboard-write"
					allowfullscreen
				></iframe>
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
</style>
