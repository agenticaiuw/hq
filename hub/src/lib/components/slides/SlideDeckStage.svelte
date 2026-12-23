<script lang="ts">
	import { pageMediaUrl, type DeckSlide } from '$lib/meet';
	import SlideDeckPanel from './SlideDeckPanel.svelte';
	import SlideView from './SlideView.svelte';

	let {
		slug,
		title,
		initialSlides = [],
		canEdit = false
	}: {
		slug: string;
		title: string;
		initialSlides: DeckSlide[];
		canEdit: boolean;
	} = $props();

	let slides = $state<DeckSlide[]>([]);
	let currentIndex = $state(0);
	let presenting = $state(false);
	let adding = $state(false);
	let deckSlug = $state('');
	let panelRef = $state<SlideDeckPanel | null>(null);

	$effect(() => {
		if (slug !== deckSlug) {
			deckSlug = slug;
			slides = initialSlides;
			currentIndex = 0;
			presenting = false;
			adding = false;
		}
	});

	const safeIndex = $derived(slides.length ? Math.max(0, Math.min(currentIndex, slides.length - 1)) : 0);
	const currentSlide = $derived(slides[safeIndex] ?? null);
	const slidesApiUrl = $derived(`/handbook/${encodeURIComponent(slug)}/slides`);
	const mediaApiUrl = $derived(`/handbook/${encodeURIComponent(slug)}/media`);

	function go(delta: number) {
		if (!slides.length) return;
		currentIndex = Math.max(0, Math.min(slides.length - 1, safeIndex + delta));
	}

	function onKey(e: KeyboardEvent) {
		const target = e.target as HTMLElement | null;
		if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
		if (e.key === 'ArrowRight' || e.key === 'PageDown') {
			e.preventDefault();
			go(1);
		} else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
			e.preventDefault();
			go(-1);
		} else if (e.key === 'Escape' && presenting) {
			e.preventDefault();
			presenting = false;
		}
	}

	$effect(() => {
		if (typeof window === 'undefined') return;
		window.addEventListener('keydown', onKey);
		return () => window.removeEventListener('keydown', onKey);
	});
</script>

<section class="deck-layout" class:is-presenting={presenting} aria-label="{title} slide deck">
	<div class="deck-main">
		<div class="deck-stage">
			{#if currentSlide}
				<SlideView
					slide={currentSlide}
					resolveMediaUrl={(key) => pageMediaUrl(slug, key)}
					isPresenter={true}
					followSync={false}
				/>
			{:else}
				<div class="deck-empty-stage">
					<p>No slides in this deck yet.</p>
					{#if canEdit}
						<button type="button" class="btn primary small" onclick={() => panelRef?.openNew('title')}>Add first slide</button>
					{/if}
				</div>
			{/if}
		</div>

		<div class="deck-controls">
			<div class="deck-nav-group">
				<button type="button" class="btn small" disabled={safeIndex <= 0} onclick={() => go(-1)} aria-label="Previous slide">← Prev</button>
				<span class="deck-counter">{slides.length ? `${safeIndex + 1} / ${slides.length}` : '0 / 0'}</span>
				<button type="button" class="btn small" disabled={safeIndex >= slides.length - 1} onclick={() => go(1)} aria-label="Next slide">Next →</button>
			</div>
			<div class="deck-right-controls">
				{#if slides.length > 0}
					<button type="button" class="btn small" class:primary={!presenting} onclick={() => (presenting = !presenting)}>
						{presenting ? 'Exit present' : 'Present'}
					</button>
				{/if}
			</div>
		</div>
	</div>

	{#if !presenting}
		<aside class="card deck-rail" aria-label="Slides">
			<header class="deck-rail-head">
				<h2 class="section-title" style="margin:0;">Slides <span class="count">{slides.length}</span></h2>
				{#if canEdit && !adding}
					<button type="button" class="btn small" onclick={() => panelRef?.openNew('title')}>+ Slide</button>
				{/if}
			</header>
			<SlideDeckPanel
				bind:this={panelRef}
				{slides}
				currentIndex={safeIndex}
				canManage={canEdit}
				canAdd={canEdit}
				{slidesApiUrl}
				{mediaApiUrl}
				bind:adding
				onSelect={(idx) => (currentIndex = idx)}
				onSlidesChanged={(next) => (slides = next)}
			/>
		</aside>
	{/if}
</section>

<style>
	.deck-layout {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 320px;
		gap: 18px;
		align-items: start;
	}
	.deck-layout.is-presenting {
		position: fixed;
		inset: 0;
		z-index: 90;
		display: flex;
		flex-direction: column;
		padding: 16px;
		background: #0c0b0a;
	}
	.deck-main {
		display: flex;
		flex-direction: column;
		gap: 12px;
		min-width: 0;
	}
	.deck-layout.is-presenting .deck-main {
		flex: 1;
		min-height: 0;
	}
	.deck-stage {
		width: 100%;
		aspect-ratio: 16 / 9;
		min-height: 320px;
		max-height: 74vh;
		border-radius: 14px;
		border: 1px solid var(--line-strong);
		background: #141210;
		overflow: hidden;
		display: flex;
	}
	.deck-layout.is-presenting .deck-stage {
		flex: 1;
		aspect-ratio: auto;
		max-height: none;
	}
	.deck-empty-stage {
		margin: auto;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 12px;
		color: var(--muted);
		padding: 32px;
		text-align: center;
	}
	.deck-empty-stage p { margin: 0; }
	.deck-controls {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		flex-wrap: wrap;
	}
	.deck-nav-group, .deck-right-controls {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.deck-counter {
		font: 600 0.84rem/1 var(--mono);
		color: var(--muted);
		min-width: 56px;
		text-align: center;
	}
	.deck-rail {
		display: flex;
		flex-direction: column;
		gap: 12px;
		padding: 14px;
		max-height: 78vh;
		overflow-y: auto;
	}
	.deck-rail-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}
	@media (max-width: 1024px) {
		.deck-layout { grid-template-columns: minmax(0, 1fr); }
		.deck-rail { max-height: none; }
		.deck-stage { aspect-ratio: auto; min-height: 240px; max-height: none; }
	}
</style>
