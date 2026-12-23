<script lang="ts">
	import { parseSlideMeta, type DeckSlide, type SlideKind } from '$lib/meet';
	import { esc } from '$lib/ui';

	let {
		slides = [],
		currentIndex = 0,
		canManage = false,
		canAdd = false,
		slidesApiUrl,
		mediaApiUrl,
		showPresentControls = false,
		isPresenting = false,
		disablePick = false,
		autoSelectOnCreate = true,
		adding = $bindable(false),
		onSelect,
		onStopPresent,
		onSlidesChanged
	}: {
		slides: DeckSlide[];
		currentIndex?: number;
		canManage: boolean;
		canAdd?: boolean;
		slidesApiUrl: string;
		mediaApiUrl: string;
		showPresentControls?: boolean;
		isPresenting?: boolean;
		disablePick?: boolean;
		autoSelectOnCreate?: boolean;
		adding?: boolean;
		onSelect: (index: number) => void;
		onStopPresent?: () => void;
		onSlidesChanged: (next: DeckSlide[]) => void;
	} = $props();

	let editingId = $state<string | null>(null);
	let kind = $state<SlideKind>('title');
	let title = $state('');
	let subtitle = $state('');
	let eyebrow = $state('');
	let bulletsText = $state('');
	let sourceUrl = $state('');
	let sourceLabel = $state('');
	let bodyText = $state('');
	let xUrlsText = $state('');
	let mediaKey = $state('');
	let mediaType = $state('');
	let busy = $state(false);
	let formErr = $state('');
	let prevAdding = false;

	const formOpen = $derived(adding || editingId !== null);

	$effect(() => {
		if (adding && !prevAdding && editingId !== null) {
			editingId = null;
			kind = 'title';
			title = '';
			subtitle = '';
			eyebrow = '';
			bulletsText = '';
			sourceUrl = '';
			sourceLabel = '';
			bodyText = '';
			xUrlsText = '';
			mediaKey = '';
			mediaType = '';
			formErr = '';
		}
		prevAdding = adding;
	});

	export function openNew(defaultKind: SlideKind = 'title') {
		resetForm();
		kind = defaultKind;
		adding = true;
	}

	function openEdit(s: DeckSlide) {
		const m = parseSlideMeta(s.meta_json);
		editingId = s.id;
		adding = false;
		kind = s.kind;
		title = s.title;
		subtitle = s.subtitle;
		eyebrow = m.eyebrow ?? '';
		bulletsText = (m.bullets ?? []).join('\n');
		sourceUrl = s.source_url;
		sourceLabel = s.source_label;
		bodyText = s.body_html;
		xUrlsText = (m.xUrls ?? []).join('\n');
		mediaKey = s.media_key;
		mediaType = s.media_type;
		formErr = '';
	}

	function resetForm() {
		editingId = null;
		adding = false;
		kind = 'title';
		title = '';
		subtitle = '';
		eyebrow = '';
		bulletsText = '';
		sourceUrl = '';
		sourceLabel = '';
		bodyText = '';
		xUrlsText = '';
		mediaKey = '';
		mediaType = '';
		formErr = '';
	}

	async function importArticleUrl() {
		if (!sourceUrl.trim()) return;
		busy = true;
		formErr = '';
		try {
			const res = await fetch(slidesApiUrl, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'fetch_article', url: sourceUrl.trim() })
			});
			const data = (await res.json()) as { ok?: boolean; article?: { title: string; subtitle?: string; source_label: string; source_url: string; body_html: string }; error?: string };
			if (!res.ok || !data.article) throw new Error(data.error || 'Import failed');
			title = data.article.title;
			subtitle = data.article.subtitle ?? '';
			sourceLabel = data.article.source_label;
			sourceUrl = data.article.source_url;
			bodyText = data.article.body_html;
		} catch (e) {
			formErr = e instanceof Error ? e.message : 'Import failed';
		} finally {
			busy = false;
		}
	}

	async function uploadMedia(ev: Event) {
		const input = ev.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		busy = true;
		formErr = '';
		try {
			const fd = new FormData();
			fd.set('file', file);
			const res = await fetch(mediaApiUrl, { method: 'POST', body: fd });
			const data = (await res.json()) as { ok?: boolean; key?: string; mediaType?: string; error?: string };
			if (!res.ok || !data.key) throw new Error(data.error || 'Upload failed');
			mediaKey = data.key;
			mediaType = data.mediaType ?? file.type;
			if (!title.trim()) title = file.name.replace(/\.[^.]+$/, '');
		} catch (e) {
			formErr = e instanceof Error ? e.message : 'Upload failed';
		} finally {
			busy = false;
			input.value = '';
		}
	}

	async function saveSlide(ev: SubmitEvent) {
		ev.preventDefault();
		if (!title.trim() && !mediaKey && !sourceUrl.trim() && !bodyText.trim()) {
			formErr = 'Add a title, URL, or file.';
			return;
		}
		busy = true;
		formErr = '';
		try {
			const body_html =
				bodyText.trim() && !/^\s*</.test(bodyText)
					? bodyText
							.split(/\n{2,}/)
							.map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`)
							.join('')
					: bodyText;
			let autoLabel = sourceLabel.trim();
			if (!autoLabel && sourceUrl.trim()) {
				try { autoLabel = new URL(sourceUrl.trim()).hostname.replace(/^www\./, ''); } catch {}
			}
			const bullets = bulletsText.split('\n').map((l) => l.trim()).filter(Boolean);
			const xUrls = xUrlsText.split('\n').map((l) => l.trim()).filter(Boolean);
			const meta: Record<string, unknown> = {};
			if (eyebrow.trim()) meta.eyebrow = eyebrow.trim();
			if (bullets.length) meta.bullets = bullets;
			if (xUrls.length) meta.xUrls = xUrls;

			const payload = {
				action: editingId ? 'update' : 'create',
				...(editingId ? { id: editingId } : {}),
				kind,
				title: title.trim() || autoLabel || 'Untitled slide',
				subtitle: subtitle.trim(),
				body_html,
				source_url: sourceUrl.trim(),
				source_label: autoLabel,
				media_key: mediaKey || (kind === 'image' && /^https?:\/\//i.test(sourceUrl.trim()) ? sourceUrl.trim() : ''),
				media_type: mediaType,
				meta
			};

			const res = await fetch(slidesApiUrl, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload)
			});
			const data = (await res.json()) as { ok?: boolean; slides?: DeckSlide[]; slide?: DeckSlide; error?: string };
			if (!res.ok || !data.slides) throw new Error(data.error || 'Save failed');
			const wasCreating = !editingId;
			onSlidesChanged(data.slides);
			if (wasCreating && autoSelectOnCreate && !disablePick && data.slides.length) onSelect(data.slides.length - 1);
			resetForm();
		} catch (e) {
			formErr = e instanceof Error ? e.message : 'Save failed';
		} finally {
			busy = false;
		}
	}

	async function moveSlide(index: number, delta: -1 | 1) {
		const target = index + delta;
		if (target < 0 || target >= slides.length) return;
		const order = slides.map((s) => s.id);
		[order[index], order[target]] = [order[target], order[index]];
		const res = await fetch(slidesApiUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'reorder', order })
		});
		if (res.ok) {
			const data = (await res.json()) as { slides?: DeckSlide[] };
			if (data.slides) {
				onSlidesChanged(data.slides);
				if (!showPresentControls || isPresenting) {
					if (currentIndex === index) onSelect(target);
					else if (currentIndex === target) onSelect(index);
				}
			}
		}
	}

	async function removeSlide(id: string, index: number) {
		const res = await fetch(slidesApiUrl, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'delete', id })
		});
		if (res.ok) {
			const data = (await res.json()) as { slides?: DeckSlide[] };
			if (data.slides) {
				if (editingId === id) resetForm();
				onSlidesChanged(data.slides);
				if ((!showPresentControls || isPresenting) && data.slides.length) {
					onSelect(Math.min(currentIndex > index ? currentIndex - 1 : currentIndex, data.slides.length - 1));
				}
			}
		}
	}

	function kindLabel(k: SlideKind): string {
		return k === 'title' ? 'Title' : k === 'article' ? 'Article' : k === 'video' ? 'Video' : k === 'image' ? 'Image' : 'Embed';
	}
</script>

<div class="sdp-root">
	{#if formOpen && (canManage || canAdd)}
		<form class="sdp-form" onsubmit={saveSlide}>
			<div class="sdp-form-head">
				<strong>{editingId ? 'Edit slide' : 'New slide'}</strong>
				<button type="button" class="sdp-mini-btn" onclick={resetForm}>Cancel</button>
			</div>

			<div class="sdp-seg" role="group" aria-label="Slide type">
				{#each [['title', 'Title'], ['article', 'Article'], ['image', 'Image'], ['video', 'Video'], ['embed', 'Embed']] as [v, label]}
					<button type="button" class:active={kind === v} onclick={() => (kind = v as SlideKind)}>{label}</button>
				{/each}
			</div>

			{#if kind === 'title'}
				<input type="text" bind:value={eyebrow} aria-label="Eyebrow" placeholder="Eyebrow" maxlength={80} />
				<input type="text" bind:value={title} aria-label="Title" placeholder="Title" maxlength={240} required />
				<input type="text" bind:value={subtitle} aria-label="Subtitle" placeholder="Subtitle" maxlength={600} />
				<textarea rows="3" bind:value={bulletsText} aria-label="Bullets" placeholder="Bullets"></textarea>
				<label class="sdp-upload">
					<input type="file" accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,video/quicktime" onchange={uploadMedia} />
					<span>{mediaKey ? 'Media attached ✓' : 'Attach image or video'}</span>
				</label>
			{:else if kind === 'article'}
				<div class="sdp-import-row">
					<input type="url" bind:value={sourceUrl} aria-label="Article URL" placeholder="URL" />
					<button type="button" class="sdp-mini-btn" disabled={busy || !sourceUrl.trim()} onclick={importArticleUrl}>{busy ? '…' : 'Import'}</button>
				</div>
				<input type="text" bind:value={title} aria-label="Title" placeholder="Title" maxlength={240} />
				<textarea rows="4" bind:value={bodyText} aria-label="Body" placeholder="Body"></textarea>
			{:else if kind === 'video' || kind === 'image'}
				<label class="sdp-upload">
					<input type="file" accept={kind === 'video' ? 'video/mp4,video/webm,video/quicktime' : 'image/png,image/jpeg,image/webp,image/gif'} onchange={uploadMedia} />
					<span>{mediaKey ? 'Uploaded ✓' : `Upload ${kind}`}</span>
				</label>
				<input type="url" bind:value={sourceUrl} aria-label="Media URL" placeholder="URL" />
				<input type="text" bind:value={title} aria-label="Title" placeholder="Title" maxlength={240} />
				{#if kind === 'image'}
					<textarea rows="2" bind:value={xUrlsText} aria-label="X post URLs" placeholder="X URLs"></textarea>
				{/if}
			{:else if kind === 'embed'}
				<input type="url" bind:value={sourceUrl} aria-label="Embed URL" placeholder="URL" required />
				<input type="text" bind:value={title} aria-label="Title" placeholder="Title" maxlength={240} />
			{/if}

			{#if mediaKey}
				<button type="button" class="sdp-clear-media" onclick={() => ((mediaKey = ''), (mediaType = ''))}>Remove attached media</button>
			{/if}
			{#if formErr}<p class="sdp-err">{formErr}</p>{/if}
			<div class="sdp-actions">
				<button type="submit" class="sdp-solid" disabled={busy}>{busy ? 'Saving…' : editingId ? 'Save slide' : 'Add slide'}</button>
			</div>
		</form>
	{/if}

	{#if slides.length}
		{#if showPresentControls}
			<div class="sdp-cta-row">
				{#if isPresenting}
					<button type="button" class="sdp-mini-btn danger" onclick={onStopPresent}>Stop presenting</button>
				{:else}
					<button type="button" class="sdp-solid full" onclick={() => onSelect(currentIndex || 0)}>Present deck</button>
				{/if}
			</div>
		{/if}
		<ul class="sdp-list">
			{#each slides as s, i (s.id)}
				<li class="sdp-item" class:is-current={!disablePick && currentIndex === i && (!showPresentControls || isPresenting)}>
					<button type="button" class="sdp-pick" disabled={disablePick} onclick={() => !disablePick && onSelect(i)}>
						<span class="sdp-num">{i + 1}</span>
						<span class="sdp-info">
							<span class="sdp-name">{s.title || 'Untitled slide'}</span>
							<span class="sdp-meta">
								<span>{kindLabel(s.kind)}</span>
								{#if s.source_label}<span class="sdp-meta-src">{s.source_label}</span>{/if}
							</span>
						</span>
					</button>
					{#if canManage}
						<div class="sdp-ops">
							<button type="button" aria-label="Edit slide" title="Edit" onclick={() => openEdit(s)}>✎</button>
							<button type="button" aria-label="Move up" title="Move up" disabled={i === 0} onclick={() => moveSlide(i, -1)}>↑</button>
							<button type="button" aria-label="Move down" title="Move down" disabled={i === slides.length - 1} onclick={() => moveSlide(i, 1)}>↓</button>
							<button type="button" aria-label="Delete slide" title="Delete" onclick={() => removeSlide(s.id, i)}>×</button>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{:else if !formOpen}
		<p class="sdp-empty">No slides yet.</p>
	{/if}
</div>

<style>
	.sdp-root { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
	.sdp-form {
		display: flex; flex-direction: column; gap: 8px;
		padding: 12px; border-radius: 12px; background: #211e1b; border: 1px solid var(--line-strong);
	}
	.sdp-form-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 0.85rem; }
	.sdp-form input[type='text'], .sdp-form input[type='url'], .sdp-form textarea {
		width: 100%; border: 1px solid var(--line); background: #141210; color: var(--fg);
		border-radius: 8px; padding: 8px 10px; font: 0.84rem/1.4 var(--sans);
	}
	.sdp-seg { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 3px; background: #141210; padding: 3px; border-radius: 9px; border: 1px solid var(--line); }
	.sdp-seg button {
		border: 0; background: transparent; color: var(--muted); padding: 6px 2px; border-radius: 6px;
		font: 500 0.74rem/1.1 var(--sans); cursor: pointer; white-space: nowrap;
	}
	.sdp-seg button.active { background: var(--surface-3); color: var(--fg); font-weight: 600; }
	.sdp-import-row { display: flex; gap: 6px; }
	.sdp-import-row input { flex: 1; min-width: 0; }
	.sdp-upload {
		display: flex; align-items: center; justify-content: center; padding: 10px;
		border-radius: 8px; border: 1px dashed var(--line-strong); background: #161412;
		color: var(--muted); font-size: 0.8rem; cursor: pointer; text-align: center;
	}
	.sdp-upload:hover { color: var(--fg); border-color: var(--muted); }
	.sdp-upload input { display: none; }
	.sdp-clear-media { align-self: flex-start; border: 0; background: none; padding: 0; color: var(--muted); font: 500 0.76rem/1.2 var(--sans); cursor: pointer; text-decoration: underline; }
	.sdp-clear-media:hover { color: var(--fg); }
	.sdp-err { margin: 0; color: #fca5a5; font-size: 0.8rem; }
	.sdp-actions { display: flex; justify-content: flex-end; gap: 8px; }
	.sdp-cta-row { display: flex; gap: 8px; }
	.sdp-mini-btn {
		border: 1px solid var(--line-strong); background: var(--surface-2); color: var(--fg);
		font: 500 0.78rem/1 var(--sans); padding: 6px 10px; border-radius: 999px;
		cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
	}
	.sdp-mini-btn:hover:not(:disabled) { background: var(--surface-3); }
	.sdp-mini-btn:disabled { opacity: 0.45; cursor: not-allowed; }
	.sdp-mini-btn.danger { color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
	.sdp-solid {
		border: 0; background: var(--primary); color: #fff;
		font: 600 0.82rem/1 var(--sans); padding: 8px 14px; border-radius: 999px; cursor: pointer;
	}
	.sdp-solid:hover:not(:disabled) { background: var(--primary-hover); }
	.sdp-solid:disabled { opacity: 0.5; cursor: not-allowed; }
	.sdp-solid.full { width: 100%; padding: 9px 14px; }
	.sdp-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
	.sdp-item {
		display: flex; align-items: center; gap: 6px; padding: 6px; border-radius: 10px;
		background: #201d1a; border: 1px solid var(--line);
	}
	.sdp-item.is-current { border-color: var(--accent); background: rgba(255, 107, 95, 0.1); }
	.sdp-pick {
		flex: 1; min-width: 0; border: 0; background: transparent; color: inherit;
		display: flex; align-items: center; gap: 9px; text-align: left; padding: 2px 4px; cursor: pointer;
	}
	.sdp-pick:disabled { cursor: default; }
	.sdp-num {
		width: 22px; height: 22px; border-radius: 6px; background: var(--surface-3); color: var(--muted);
		font: 600 0.74rem/22px var(--sans); text-align: center; flex: none;
	}
	.sdp-item.is-current .sdp-num { background: var(--accent); color: #fff; }
	.sdp-info { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
	.sdp-name { font-size: 0.84rem; font-weight: 500; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.sdp-meta { display: flex; align-items: center; gap: 8px; font-size: 0.72rem; color: var(--muted); min-width: 0; }
	.sdp-meta-src { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; opacity: 0.85; }
	.sdp-ops { display: flex; gap: 2px; flex: none; }
	.sdp-ops button {
		width: 24px; height: 24px; border-radius: 6px; border: 0; background: transparent;
		color: var(--muted); cursor: pointer; font-size: 0.82rem;
	}
	.sdp-ops button:hover:not(:disabled) { background: var(--surface-3); color: var(--fg); }
	.sdp-ops button:disabled { opacity: 0.3; cursor: not-allowed; }
	.sdp-empty { margin: 16px 0; text-align: center; color: var(--muted); font-size: 0.86rem; }
</style>
