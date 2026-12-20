<script lang="ts">
	import {
		formatBytes,
		formatDuration,
		type CallPeerSummary,
		type ChatMsg,
		type DeckSyncState,
		type MeetingSlide,
		type RecordingSession,
		type SlideKind
	} from '$lib/meet';

	export type DrawerTab = 'slides' | 'people' | 'chat' | 'recordings';

	let {
		meetingId,
		tab,
		canManage,
		isGuest,
		inviteToken = '',
		slides = [],
		deck,
		peers = [],
		localName,
		localMic,
		localCam,
		localHand,
		chat = [],
		recordings = [],
		onClose,
		onPresentSlide,
		onStopPresent,
		onSlidesChanged,
		onSendChat,
		onRecordingsChanged
	}: {
		meetingId: number;
		tab: DrawerTab;
		canManage: boolean;
		isGuest: boolean;
		inviteToken?: string;
		slides: MeetingSlide[];
		deck: DeckSyncState;
		peers: CallPeerSummary[];
		localName: string;
		localMic: boolean;
		localCam: boolean;
		localHand: boolean;
		chat: ChatMsg[];
		recordings: RecordingSession[];
		onClose: () => void;
		onPresentSlide: (index: number) => void;
		onStopPresent: () => void;
		onSlidesChanged: (next: MeetingSlide[]) => void;
		onSendChat: (text: string) => void;
		onRecordingsChanged: (next: RecordingSession[]) => void;
	} = $props();

	let adding = $state(false);
	let kind = $state<SlideKind>('article');
	let title = $state('');
	let subtitle = $state('');
	let sourceUrl = $state('');
	let sourceLabel = $state('');
	let bodyText = $state('');
	let bulletsText = $state('');
	let mediaKey = $state('');
	let mediaType = $state('');
	let busy = $state(false);
	let formErr = $state('');
	let chatInput = $state('');
	let copied = $state<'member' | 'guest' | null>(null);
	let previewTrackId = $state<string | null>(null);

	function resetForm() {
		title = '';
		subtitle = '';
		sourceUrl = '';
		sourceLabel = '';
		bodyText = '';
		bulletsText = '';
		mediaKey = '';
		mediaType = '';
		formErr = '';
		adding = false;
	}

	async function importArticleUrl() {
		if (!sourceUrl.trim()) return;
		busy = true;
		formErr = '';
		try {
			const res = await fetch(`/meet/${meetingId}/slides`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'fetch_article', url: sourceUrl.trim() })
			});
			const data = (await res.json()) as { ok?: boolean; article?: { title: string; subtitle: string; source_label: string; source_url: string; body_html: string }; error?: string };
			if (!res.ok || !data.article) throw new Error(data.error || 'Import failed');
			title = data.article.title;
			subtitle = data.article.subtitle;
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
			const res = await fetch(`/meet/${meetingId}/media`, { method: 'POST', body: fd });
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
		if (!title.trim() && !mediaKey && !sourceUrl.trim()) {
			formErr = 'Add a title, URL, or file.';
			return;
		}
		busy = true;
		formErr = '';
		try {
			const bullets = bulletsText.split('\n').map((s) => s.trim()).filter(Boolean);
			const body_html =
				kind === 'article' && bodyText.trim() && !/^\s*</.test(bodyText)
					? bodyText
							.split(/\n{2,}/)
							.map((p) => `<p>${p.trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>')}</p>`)
							.join('')
					: bodyText;
			const res = await fetch(`/meet/${meetingId}/slides`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'create',
					kind,
					title: title.trim() || 'Untitled slide',
					subtitle: subtitle.trim(),
					body_html,
					source_url: sourceUrl.trim(),
					source_label: sourceLabel.trim(),
					media_key: mediaKey.trim(),
					media_type: mediaType.trim(),
					meta: bullets.length ? { bullets } : {}
				})
			});
			const data = (await res.json()) as { ok?: boolean; slides?: MeetingSlide[]; error?: string };
			if (!res.ok || !data.slides) throw new Error(data.error || 'Save failed');
			onSlidesChanged(data.slides);
			resetForm();
		} catch (e) {
			formErr = e instanceof Error ? e.message : 'Save failed';
		} finally {
			busy = false;
		}
	}

	async function moveSlide(index: number, delta: number) {
		const nextIdx = index + delta;
		if (nextIdx < 0 || nextIdx >= slides.length) return;
		const ids = slides.map((s) => s.id);
		const [moved] = ids.splice(index, 1);
		ids.splice(nextIdx, 0, moved);
		const res = await fetch(`/meet/${meetingId}/slides`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'reorder', order: ids })
		});
		const data = (await res.json()) as { slides?: MeetingSlide[] };
		if (res.ok && data.slides) onSlidesChanged(data.slides);
	}

	async function removeSlide(id: string) {
		const res = await fetch(`/meet/${meetingId}/slides`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'delete', id })
		});
		const data = (await res.json()) as { slides?: MeetingSlide[] };
		if (res.ok && data.slides) onSlidesChanged(data.slides);
	}

	async function deleteSession(sessionId: string) {
		if (!confirm('Delete this recording session and all its ISO tracks from Cloudflare R2?')) return;
		const res = await fetch(`/meet/${meetingId}/recordings`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'delete', sessionId })
		});
		const data = (await res.json()) as { sessions?: RecordingSession[] };
		if (res.ok && data.sessions) onRecordingsChanged(data.sessions);
	}

	async function copyLink(kindLink: 'member' | 'guest') {
		const url = kindLink === 'guest' && inviteToken ? `${location.origin}/meet/${meetingId}?k=${inviteToken}` : `${location.origin}/meet/${meetingId}`;
		try {
			await navigator.clipboard.writeText(url);
			copied = kindLink;
			setTimeout(() => (copied = null), 1800);
		} catch {}
	}

	function submitChat(ev: SubmitEvent) {
		ev.preventDefault();
		const text = chatInput.trim();
		if (!text) return;
		onSendChat(text);
		chatInput = '';
	}

	const kindLabel = (k: SlideKind) =>
		k === 'article' ? 'Article' : k === 'video' ? 'Video' : k === 'image' ? 'Image' : k === 'embed' ? 'Embed' : 'Slide';
	const trackBadge = (k: string) =>
		k === 'camera' ? 'Cam ISO' : k === 'presentation' ? 'Slides ISO' : k === 'mix_audio' ? 'Audio Mix' : 'Program';
</script>

<aside class="drawer" aria-label={tab}>
	<header class="drawer-head">
		<h2>{tab === 'slides' ? 'Slides' : tab === 'people' ? `People (${peers.length + 1})` : tab === 'chat' ? 'Chat' : 'Recordings'}</h2>
		<div class="drawer-head-actions">
			{#if tab === 'slides' && canManage}
				<button type="button" class="drawer-mini-btn" onclick={() => (adding = !adding)}>{adding ? 'Cancel' : '+ Add'}</button>
			{/if}
			<button type="button" class="drawer-close" aria-label="Close panel" onclick={onClose}>×</button>
		</div>
	</header>

	<div class="drawer-body">
		{#if tab === 'slides'}
			{#if adding && canManage}
				<form class="slide-form" onsubmit={saveSlide}>
					<div class="seg-row" role="group" aria-label="Slide type">
						{#each [['article', 'Article'], ['video', 'Video'], ['image', 'Image'], ['title', 'Title'], ['embed', 'Embed']] as [v, label]}
							<button type="button" class:active={kind === v} onclick={() => (kind = v as SlideKind)}>{label}</button>
						{/each}
					</div>

					{#if kind === 'article'}
						<div class="import-row">
							<input type="url" bind:value={sourceUrl} placeholder="Article URL" />
							<button type="button" class="drawer-mini-btn" disabled={busy || !sourceUrl.trim()} onclick={importArticleUrl}>{busy ? '…' : 'Import'}</button>
						</div>
					{:else if kind === 'video' || kind === 'image'}
						<label class="upload-drop">
							<input type="file" accept={kind === 'video' ? 'video/mp4,video/webm,video/quicktime' : 'image/png,image/jpeg,image/webp,image/gif'} onchange={uploadMedia} />
							<span>{mediaKey ? 'Uploaded to Cloudflare R2 ✓' : `Upload ${kind} file`}</span>
						</label>
						<input type="url" bind:value={sourceUrl} placeholder={kind === 'video' ? 'Or YouTube / Vimeo / video URL' : 'Or image URL'} />
					{:else if kind === 'embed'}
						<input type="url" bind:value={sourceUrl} placeholder="HTTPS embed URL" required />
					{/if}

					<input type="text" bind:value={title} placeholder="Title" />
					<input type="text" bind:value={subtitle} placeholder="Subtitle" />

					{#if kind === 'article'}
						<textarea rows="5" bind:value={bodyText} placeholder="Article content"></textarea>
					{:else if kind === 'title' || kind === 'video' || kind === 'image'}
						<textarea rows="3" bind:value={bulletsText} placeholder="Key points (one per line)"></textarea>
					{/if}

					{#if formErr}<p class="form-err">{formErr}</p>{/if}
					<div class="form-actions">
						<button type="submit" class="btn-solid" disabled={busy}>{busy ? 'Saving…' : 'Add slide'}</button>
					</div>
				</form>
			{/if}

			{#if slides.length}
				<div class="deck-cta-row">
					{#if deck.active}
						<button type="button" class="drawer-mini-btn danger" onclick={onStopPresent}>Stop presenting</button>
					{:else}
						<button type="button" class="btn-solid full" onclick={() => onPresentSlide(deck.slideIndex || 0)}>Present deck</button>
					{/if}
				</div>
				<ul class="slide-list">
					{#each slides as s, i (s.id)}
						<li class="slide-item" class:is-current={deck.active && deck.slideIndex === i}>
							<button type="button" class="slide-pick" onclick={() => onPresentSlide(i)}>
								<span class="slide-num">{i + 1}</span>
								<span class="slide-info">
									<span class="slide-name">{s.title || 'Untitled'}</span>
									<span class="slide-meta">{kindLabel(s.kind)}{s.source_label ? ` · ${s.source_label}` : ''}</span>
								</span>
							</button>
							{#if canManage}
								<div class="slide-ops">
									<button type="button" aria-label="Move up" disabled={i === 0} onclick={() => moveSlide(i, -1)}>↑</button>
									<button type="button" aria-label="Move down" disabled={i === slides.length - 1} onclick={() => moveSlide(i, 1)}>↓</button>
									<button type="button" aria-label="Delete" onclick={() => removeSlide(s.id)}>×</button>
								</div>
							{/if}
						</li>
					{/each}
				</ul>
			{:else}
				<p class="drawer-empty">No slides prepared yet.</p>
			{/if}

		{:else if tab === 'people'}
			<div class="link-actions">
				<button type="button" class="drawer-mini-btn full" onclick={() => copyLink('member')}>{copied === 'member' ? 'Link copied ✓' : 'Copy meeting link'}</button>
				{#if canManage && inviteToken}
					<button type="button" class="drawer-mini-btn full" onclick={() => copyLink('guest')}>{copied === 'guest' ? 'Open invite copied ✓' : 'Copy open guest link'}</button>
				{/if}
			</div>
			<ul class="people-list">
				<li class="person-row">
					<span class="person-name">{localName} <span class="person-tag">You</span></span>
					<span class="person-state">
						{#if localHand}<span class="tag-pill">Hand</span>{/if}
						{#if !localMic}<span class="tag-pill off">Muted</span>{/if}
						{#if !localCam}<span class="tag-pill">Cam off</span>{/if}
					</span>
				</li>
				{#each peers as p (p.peerId)}
					<li class="person-row">
						<span class="person-name">{p.name}</span>
						<span class="person-state">
							{#if p.hand}<span class="tag-pill">Hand</span>{/if}
							{#if !p.mic}<span class="tag-pill off">Muted</span>{/if}
							{#if !p.cam}<span class="tag-pill">Cam off</span>{/if}
						</span>
					</li>
				{/each}
			</ul>

		{:else if tab === 'chat'}
			<div class="chat-feed">
				{#if !chat.length}
					<p class="drawer-empty">Messages stay in this call.</p>
				{:else}
					{#each chat as msg (msg.id)}
						<div class="chat-msg">
							<div class="chat-head">
								<strong>{msg.name}</strong>
								<span>{new Date(msg.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
							</div>
							<p>{msg.text}</p>
						</div>
					{/each}
				{/if}
			</div>
			<form class="chat-form" onsubmit={submitChat}>
				<input type="text" bind:value={chatInput} maxlength="1000" placeholder="Message" />
				<button type="submit" class="btn-solid" disabled={!chatInput.trim()}>Send</button>
			</form>

		{:else if tab === 'recordings'}
			{#if isGuest}
				<p class="drawer-empty">Sign in to access Cloudflare recordings.</p>
			{:else if !recordings.length}
				<p class="drawer-empty">No recordings yet.</p>
			{:else}
				<div class="rec-list">
					{#each recordings as sess (sess.id)}
						<section class="rec-card">
							<div class="rec-head">
								<div>
									<strong class="rec-title">{sess.title}</strong>
									<div class="rec-sub">{formatDuration(sess.duration_sec)} · {sess.tracks.length} tracks · {sess.status}</div>
								</div>
								<div class="rec-head-btns">
									<a class="drawer-mini-btn" href="/meet/{meetingId}/recordings/{sess.id}/manifest?download=1">Manifest</a>
									{#if canManage}
										<button type="button" class="drawer-mini-btn danger" onclick={() => deleteSession(sess.id)}>Delete</button>
									{/if}
								</div>
							</div>
							<ul class="track-list">
								{#each sess.tracks as t (t.id)}
									<li class="track-row">
										<div class="track-info">
											<span class="track-kind">{trackBadge(t.kind)}</span>
											<span class="track-name">{t.label}</span>
											<span class="track-size">{formatBytes(t.size)}{t.offset_ms ? ` · +${(t.offset_ms / 1000).toFixed(1)}s` : ''}</span>
										</div>
										<div class="track-actions">
											{#if t.status === 'ready'}
												<button type="button" class="drawer-mini-btn" onclick={() => (previewTrackId = previewTrackId === t.id ? null : t.id)}>{previewTrackId === t.id ? 'Hide' : 'Play'}</button>
												<a class="drawer-mini-btn" href="/meet/{meetingId}/recordings/tracks/{t.id}?download=1">Save</a>
											{:else}
												<span class="track-size">{t.status}</span>
											{/if}
										</div>
										{#if previewTrackId === t.id}
											<div class="track-preview">
												{#if t.media_type.startsWith('audio/')}
													<audio controls src="/meet/{meetingId}/recordings/tracks/{t.id}"></audio>
												{:else}
													<!-- svelte-ignore a11y_media_has_caption -->
													<video controls playsinline src="/meet/{meetingId}/recordings/tracks/{t.id}"></video>
												{/if}
											</div>
										{/if}
									</li>
								{/each}
							</ul>
						</section>
					{/each}
				</div>
			{/if}
		{/if}
	</div>
</aside>

<style>
	.drawer {
		width: 348px;
		flex: none;
		background: #181614;
		border-left: 1px solid var(--line);
		display: flex;
		flex-direction: column;
		min-height: 0;
		height: 100%;
	}
	.drawer-head {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 14px 16px;
		border-bottom: 1px solid var(--line);
	}
	.drawer-head h2 {
		font-size: 1rem;
		margin: 0;
	}
	.drawer-head-actions {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.drawer-close {
		width: 30px;
		height: 30px;
		border-radius: 999px;
		border: 0;
		background: transparent;
		color: var(--muted);
		font-size: 1.25rem;
		line-height: 1;
		cursor: pointer;
	}
	.drawer-close:hover { background: var(--surface-2); color: var(--fg); }
	.drawer-body {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 14px;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.drawer-empty {
		margin: 20px 0;
		text-align: center;
		color: var(--muted);
		font-size: 0.88rem;
	}
	.drawer-mini-btn {
		border: 1px solid var(--line-strong);
		background: var(--surface-2);
		color: var(--fg);
		font: 500 0.78rem/1 var(--sans);
		padding: 6px 10px;
		border-radius: 999px;
		cursor: pointer;
		text-decoration: none;
		display: inline-flex;
		align-items: center;
		justify-content: center;
	}
	.drawer-mini-btn:hover { background: var(--surface-3); }
	.drawer-mini-btn.danger { color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
	.drawer-mini-btn.full { width: 100%; padding: 8px 12px; }
	.btn-solid {
		border: 0;
		background: var(--primary);
		color: #fff;
		font: 600 0.82rem/1 var(--sans);
		padding: 8px 14px;
		border-radius: 999px;
		cursor: pointer;
	}
	.btn-solid:hover { background: var(--primary-hover); }
	.btn-solid:disabled { opacity: 0.5; cursor: not-allowed; }
	.btn-solid.full { width: 100%; padding: 10px 14px; }

	/* Slides tab */
	.slide-form {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		border-radius: 12px;
		background: #201d1a;
		border: 1px solid var(--line);
	}
	.seg-row {
		display: grid;
		grid-template-columns: repeat(5, 1fr);
		gap: 3px;
		background: #141210;
		padding: 3px;
		border-radius: 9px;
	}
	.seg-row button {
		border: 0;
		background: transparent;
		color: var(--muted);
		font: 500 0.74rem/1 var(--sans);
		padding: 6px 4px;
		border-radius: 7px;
		cursor: pointer;
	}
	.seg-row button.active { background: var(--surface-3); color: var(--fg); font-weight: 600; }
	.import-row { display: flex; gap: 6px; }
	.import-row input { flex: 1; min-width: 0; }
	.slide-form input,
	.slide-form textarea,
	.chat-form input {
		width: 100%;
		border: 1px solid var(--line-strong);
		background: #141210;
		color: var(--fg);
		border-radius: 8px;
		padding: 7px 10px;
		font: 0.84rem/1.4 var(--sans);
	}
	.upload-drop {
		display: flex;
		align-items: center;
		justify-content: center;
		padding: 10px;
		border: 1px dashed var(--line-strong);
		border-radius: 8px;
		font-size: 0.82rem;
		color: var(--muted);
		cursor: pointer;
	}
	.upload-drop input { display: none; }
	.form-err { margin: 0; font-size: 0.8rem; color: #fca5a5; }
	.form-actions { display: flex; justify-content: flex-end; }
	.deck-cta-row { display: flex; gap: 8px; }
	.slide-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
	.slide-item {
		display: flex;
		align-items: center;
		gap: 6px;
		padding: 8px;
		border-radius: 10px;
		border: 1px solid var(--line);
		background: #1d1a17;
	}
	.slide-item.is-current { border-color: var(--accent); background: rgba(255, 107, 95, 0.09); }
	.slide-pick {
		flex: 1;
		min-width: 0;
		border: 0;
		background: transparent;
		color: inherit;
		text-align: left;
		display: flex;
		align-items: center;
		gap: 10px;
		cursor: pointer;
		padding: 0;
	}
	.slide-num {
		flex: none;
		width: 24px;
		height: 24px;
		border-radius: 7px;
		background: #141210;
		color: var(--muted);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font: 600 0.76rem/1 var(--mono);
	}
	.slide-info { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
	.slide-name { font-size: 0.85rem; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.slide-meta { font-size: 0.75rem; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.slide-ops { display: flex; gap: 2px; }
	.slide-ops button {
		border: 0;
		background: transparent;
		color: var(--muted);
		width: 22px;
		height: 22px;
		border-radius: 6px;
		cursor: pointer;
		font-size: 0.78rem;
	}
	.slide-ops button:hover:not(:disabled) { background: var(--surface-3); color: var(--fg); }
	.slide-ops button:disabled { opacity: 0.3; cursor: default; }

	/* People tab */
	.link-actions { display: flex; flex-direction: column; gap: 6px; }
	.people-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
	.person-row {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 10px 4px;
		border-bottom: 1px solid var(--line);
		font-size: 0.88rem;
	}
	.person-tag { font-size: 0.75rem; color: var(--muted); margin-left: 4px; }
	.person-state { display: flex; gap: 4px; }
	.tag-pill {
		font-size: 0.72rem;
		padding: 2px 7px;
		border-radius: 999px;
		background: var(--surface-2);
		color: var(--muted);
	}
	.tag-pill.off { color: #fca5a5; background: rgba(239, 68, 68, 0.14); }

	/* Chat tab */
	.chat-feed { flex: 1; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; }
	.chat-msg { padding: 8px 10px; border-radius: 10px; background: #1e1b18; }
	.chat-head { display: flex; justify-content: space-between; font-size: 0.75rem; color: var(--muted); margin-bottom: 3px; }
	.chat-head strong { color: var(--fg); }
	.chat-msg p { margin: 0; font-size: 0.86rem; line-height: 1.45; white-space: pre-wrap; }
	.chat-form { display: flex; gap: 6px; padding-top: 8px; border-top: 1px solid var(--line); }

	/* Recordings tab */
	.rec-list { display: flex; flex-direction: column; gap: 12px; }
	.rec-card {
		border: 1px solid var(--line);
		border-radius: 12px;
		background: #1d1a17;
		padding: 10px 12px;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.rec-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
	.rec-title { font-size: 0.86rem; display: block; }
	.rec-sub { font-size: 0.74rem; color: var(--muted); margin-top: 2px; }
	.rec-head-btns { display: flex; gap: 5px; flex-shrink: 0; }
	.track-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
	.track-row {
		padding-top: 7px;
		border-top: 1px solid var(--line);
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.track-info { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 0.8rem; }
	.track-kind { font-size: 0.7rem; padding: 2px 6px; border-radius: 6px; background: var(--surface-3); color: var(--fg); font-weight: 600; }
	.track-name { font-weight: 500; }
	.track-size { color: var(--muted); font-size: 0.74rem; margin-left: auto; }
	.track-actions { display: flex; gap: 6px; }
	.track-preview video,
	.track-preview audio {
		width: 100%;
		border-radius: 8px;
		background: #080706;
		max-height: 190px;
	}

	@media (max-width: 900px) {
		.drawer {
			position: fixed;
			inset: 0 0 68px auto;
			width: min(360px, 92vw);
			z-index: 40;
			box-shadow: -12px 0 40px rgba(0, 0, 0, 0.6);
		}
	}
</style>
