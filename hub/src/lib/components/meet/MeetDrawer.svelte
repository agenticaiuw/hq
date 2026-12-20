<script lang="ts">
	import {
		formatBytes,
		formatDuration,
		type CallPeerSummary,
		type ChatMsg,
		type DeckSyncState,
		type MeetingSlide,
		type MeetPoll,
		type MeetPollKind,
		type RecordingSession,
		type SlideKind
	} from '$lib/meet';
	import { esc } from '$lib/ui';

	export type DrawerTab = 'agenda' | 'votes' | 'slides' | 'people' | 'chat' | 'recordings';

	let {
		meetingId,
		tab,
		canManage,
		canAddSlides = false,
		isGuest,
		guestToken = '',
		inviteToken = '',
		inLobby = false,
		myVoterKey = '',
		localPeerId = '',
		slides = [],
		deck,
		peers = [],
		localName,
		localHand,
		chat = [],
		recordings = [],
		agenda = '',
		polls = [],
		onClose,
		onPresentSlide,
		onStopPresent,
		onSlidesChanged,
		onSendChat,
		onRecordingsChanged,
		onAgendaChanged,
		onPollsChanged
	}: {
		meetingId: number;
		tab: DrawerTab;
		canManage: boolean;
		canAddSlides?: boolean;
		isGuest: boolean;
		guestToken?: string;
		inviteToken?: string;
		inLobby?: boolean;
		myVoterKey?: string;
		localPeerId?: string;
		slides: MeetingSlide[];
		deck: DeckSyncState;
		peers: CallPeerSummary[];
		localName: string;
		localHand: boolean;
		chat: ChatMsg[];
		recordings: RecordingSession[];
		agenda: string;
		polls: MeetPoll[];
		onClose: () => void;
		onPresentSlide: (index: number) => void;
		onStopPresent: () => void;
		onSlidesChanged: (next: MeetingSlide[]) => void;
		onSendChat: (text: string) => void;
		onRecordingsChanged: (next: RecordingSession[]) => void;
		onAgendaChanged: (next: string) => void;
		onPollsChanged: (next: MeetPoll[]) => void;
	} = $props();

	let adding = $state(false);
	let kind = $state<SlideKind>('article');
	let title = $state('');
	let sourceUrl = $state('');
	let sourceLabel = $state('');
	let bodyText = $state('');
	let mediaKey = $state('');
	let mediaType = $state('');
	let busy = $state(false);
	let formErr = $state('');
	let chatInput = $state('');
	let copied = $state<'member' | 'guest' | null>(null);
	let previewTrackId = $state<string | null>(null);

	// Agenda editing state (host)
	let agendaDraft = $state('');
	let agendaDirty = $state(false);
	let agendaSaving = $state(false);
	let agendaSavedAt = $state(0);
	let agendaSaveTimer: ReturnType<typeof setTimeout> | null = null;
	let agendaEditing = $state(false);

	$effect(() => {
		if (!agendaDirty) agendaDraft = agenda;
	});

	// Votes / Polls / Questions state
	let pollComposing = $state(false);
	let pollKind = $state<MeetPollKind>('vote');
	let pollPrompt = $state('');
	let pollOptionsText = $state('');
	let pollBusy = $state(false);
	let pollErr = $state('');
	let answerDrafts = $state<Record<string, string>>({});

	const qStr = $derived(guestToken ? `?k=${encodeURIComponent(guestToken)}` : '');

	function resetForm() {
		title = '';
		sourceUrl = '';
		sourceLabel = '';
		bodyText = '';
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
			const res = await fetch(`/meet/${meetingId}/slides${qStr}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'fetch_article', url: sourceUrl.trim() })
			});
			const data = (await res.json()) as { ok?: boolean; article?: { title: string; source_label: string; source_url: string; body_html: string }; error?: string };
			if (!res.ok || !data.article) throw new Error(data.error || 'Import failed');
			title = data.article.title;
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
			const res = await fetch(`/meet/${meetingId}/media${qStr}`, { method: 'POST', body: fd });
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
			formErr = 'Add a URL or file.';
			return;
		}
		busy = true;
		formErr = '';
		try {
			const body_html =
				kind === 'article' && bodyText.trim() && !/^\s*</.test(bodyText)
					? bodyText
							.split(/\n{2,}/)
							.map((p) => `<p>${esc(p.trim()).replace(/\n/g, '<br>')}</p>`)
							.join('')
					: bodyText;
			let autoLabel = sourceLabel.trim();
			if (!autoLabel && sourceUrl.trim()) {
				try { autoLabel = new URL(sourceUrl.trim()).hostname.replace(/^www\./, ''); } catch {}
			}
			const res = await fetch(`/meet/${meetingId}/slides${qStr}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: 'create',
					kind,
					title: title.trim() || autoLabel || 'Source',
					subtitle: '',
					body_html,
					source_url: sourceUrl.trim(),
					source_label: autoLabel,
					media_key: mediaKey,
					media_type: mediaType,
					meta: {}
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

	async function moveSlide(index: number, delta: -1 | 1) {
		const target = index + delta;
		if (target < 0 || target >= slides.length) return;
		const order = slides.map((s) => s.id);
		[order[index], order[target]] = [order[target], order[index]];
		const res = await fetch(`/meet/${meetingId}/slides${qStr}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'reorder', order })
		});
		if (res.ok) {
			const data = (await res.json()) as { slides?: MeetingSlide[] };
			if (data.slides) onSlidesChanged(data.slides);
		}
	}

	async function removeSlide(id: string) {
		const res = await fetch(`/meet/${meetingId}/slides${qStr}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'delete', id })
		});
		if (res.ok) {
			const data = (await res.json()) as { slides?: MeetingSlide[] };
			if (data.slides) onSlidesChanged(data.slides);
		}
	}

	async function deleteSession(sessionId: string) {
		const res = await fetch(`/meet/${meetingId}/recordings`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'delete', sessionId })
		});
		if (res.ok) {
			const data = (await res.json()) as { sessions?: RecordingSession[] };
			if (data.sessions) onRecordingsChanged(data.sessions);
		}
	}

	// Agenda save (debounced + explicit)
	function onAgendaInput(val: string) {
		agendaDraft = val;
		agendaDirty = true;
		if (agendaSaveTimer) clearTimeout(agendaSaveTimer);
		agendaSaveTimer = setTimeout(() => { void saveAgendaNow(); }, 900);
	}

	async function saveAgendaNow() {
		if (!canManage || agendaSaving) return;
		if (agendaSaveTimer) (clearTimeout(agendaSaveTimer), (agendaSaveTimer = null));
		agendaSaving = true;
		try {
			const res = await fetch(`/meet/${meetingId}/live${qStr}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'save_agenda', agenda: agendaDraft })
			});
			const data = (await res.json()) as { ok?: boolean; agenda?: string };
			if (res.ok && typeof data.agenda === 'string') {
				agendaDirty = false;
				agendaSavedAt = Date.now();
				onAgendaChanged(data.agenda);
			}
		} finally {
			agendaSaving = false;
		}
	}

	function renderAgendaHtml(raw: string): string {
		if (!raw.trim()) return '';
		if (/^\s*<(p|h[1-6]|ul|ol|div)/i.test(raw)) return raw;
		const lines = raw.split('\n');
		const out: string[] = [];
		for (const ln of lines) {
			const t = ln.trim();
			if (!t) { out.push('<div class="ag-gap"></div>'); continue; }
			const inline = (s: string) =>
				esc(s)
					.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
					.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
			if (t.startsWith('## ')) out.push(`<h4>${inline(t.slice(3))}</h4>`);
			else if (t.startsWith('# ')) out.push(`<h3>${inline(t.slice(2))}</h3>`);
			else if (/^\d+\.\s+/.test(t)) out.push(`<p class="ag-num">${inline(t)}</p>`);
			else if (/^[-*]\s+/.test(t)) out.push(`<p class="ag-bul">• ${inline(t.slice(2))}</p>`);
			else out.push(`<p>${inline(t)}</p>`);
		}
		return out.join('');
	}

	// Votes / Polls / Questions handlers
	async function createPoll(ev: SubmitEvent) {
		ev.preventDefault();
		if (!pollPrompt.trim()) { pollErr = 'Enter a question or topic.'; return; }
		pollBusy = true;
		pollErr = '';
		try {
			const options = pollKind === 'poll' ? pollOptionsText.split('\n').map((x) => x.trim()).filter(Boolean) : [];
			const res = await fetch(`/meet/${meetingId}/live${qStr}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action: 'poll_create', kind: pollKind, prompt: pollPrompt.trim(), options })
			});
			const data = (await res.json()) as { ok?: boolean; polls?: MeetPoll[]; error?: string };
			if (!res.ok || !data.polls) throw new Error(data.error || 'Could not start');
			onPollsChanged(data.polls);
			pollPrompt = '';
			pollOptionsText = '';
			pollComposing = false;
		} catch (e) {
			pollErr = e instanceof Error ? e.message : 'Failed';
		} finally {
			pollBusy = false;
		}
	}

	async function respondPoll(pollId: string, choice: string, text = '') {
		const res = await fetch(`/meet/${meetingId}/live${qStr}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'poll_respond', pollId, choice, text, name: localName, peerId: localPeerId })
		});
		if (res.ok) {
			const data = (await res.json()) as { polls?: MeetPoll[] };
			if (data.polls) onPollsChanged(data.polls);
		}
	}

	async function upvoteAnswer(pollId: string, targetKey: string) {
		const res = await fetch(`/meet/${meetingId}/live${qStr}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'poll_upvote', pollId, targetKey, name: localName, peerId: localPeerId })
		});
		if (res.ok) {
			const data = (await res.json()) as { polls?: MeetPoll[] };
			if (data.polls) onPollsChanged(data.polls);
		}
	}

	async function pollAdmin(action: 'poll_reveal' | 'poll_close' | 'poll_delete', pollId: string) {
		const res = await fetch(`/meet/${meetingId}/live${qStr}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ action, pollId })
		});
		if (res.ok) {
			const data = (await res.json()) as { polls?: MeetPoll[] };
			if (data.polls) onPollsChanged(data.polls);
		}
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
		k === 'article' ? 'Article' : k === 'video' ? 'Video' : k === 'image' ? 'Image' : k === 'embed' ? 'X / Embed' : 'Slide';
	const trackBadge = (k: string) =>
		k === 'camera' ? 'Cam ISO' : k === 'presentation' ? 'Slides ISO' : k === 'mix_audio' ? 'Audio Mix' : 'Program';
	const voteLabel = (opt: string) => (opt === 'up' ? '👍 Agree' : opt === 'sideways' ? '✊ Neutral' : opt === 'down' ? '👎 Disagree' : opt);
</script>

<aside class="drawer" aria-label={tab}>
	<header class="drawer-head">
		<h2>
			{tab === 'agenda' ? 'Agenda' : tab === 'votes' ? 'Votes & Q&A' : tab === 'slides' ? 'Slides' : tab === 'people' ? `People (${peers.length + 1})` : tab === 'chat' ? 'Chat' : 'Recordings'}
		</h2>
		<div class="drawer-head-actions">
			{#if tab === 'agenda' && canManage}
				<button type="button" class="drawer-mini-btn" onclick={() => (agendaEditing = !agendaEditing)}>{agendaEditing ? 'Preview' : 'Edit'}</button>
			{/if}
			{#if tab === 'votes' && canManage}
				<button type="button" class="drawer-mini-btn" onclick={() => (pollComposing = !pollComposing)}>{pollComposing ? 'Cancel' : '+ New'}</button>
			{/if}
			{#if tab === 'slides' && (canManage || canAddSlides)}
				<button type="button" class="drawer-mini-btn" onclick={() => (adding = !adding)}>{adding ? 'Cancel' : '+ Add'}</button>
			{/if}
			<button type="button" class="drawer-close" aria-label="Close panel" onclick={onClose}>×</button>
		</div>
	</header>

	<div class="drawer-body">
		{#if tab === 'agenda'}
			{#if canManage && (agendaEditing || !agendaDraft.trim())}
				<div class="agenda-editor">
					<textarea
						class="agenda-textarea"
						rows="16"
						value={agendaDraft}
						oninput={(e) => onAgendaInput(e.currentTarget.value)}
						placeholder="Write your talking points and thoughts…"
					></textarea>
					<div class="agenda-save-row">
						<span class="agenda-status">
							{#if agendaSaving}Saving…{:else if agendaDirty}Unsaved{:else if agendaSavedAt}Saved ✓{:else}Synced to call & recording{/if}
						</span>
						<button type="button" class="drawer-mini-btn" disabled={agendaSaving || !agendaDirty} onclick={saveAgendaNow}>Save</button>
					</div>
				</div>
			{:else if agendaDraft.trim()}
				<div class="agenda-view">{@html renderAgendaHtml(agendaDraft)}</div>
			{:else}
				<p class="drawer-empty">No agenda notes yet.</p>
			{/if}

		{:else if tab === 'votes'}
			{#if canManage && pollComposing}
				<form class="slide-form" onsubmit={createPoll}>
					<div class="seg-row cols-3" role="group" aria-label="Round type">
						{#each [['vote', 'Vote'], ['poll', 'Poll'], ['question', 'Question']] as [v, label]}
							<button type="button" class:active={pollKind === v} onclick={() => (pollKind = v as MeetPollKind)}>{label}</button>
						{/each}
					</div>
					<input type="text" bind:value={pollPrompt} maxlength="280" placeholder={pollKind === 'question' ? 'Ask everyone a question…' : 'Topic or question…'} required />
					{#if pollKind === 'poll'}
						<textarea rows="3" bind:value={pollOptionsText} placeholder="Choices (one per line)"></textarea>
					{/if}
					{#if pollErr}<p class="form-err">{pollErr}</p>{/if}
					<div class="form-actions">
						<button type="submit" class="btn-solid" disabled={pollBusy}>{pollBusy ? 'Starting…' : 'Start'}</button>
					</div>
				</form>
			{/if}

			{#if !polls.length}
				<p class="drawer-empty">{canManage ? 'Start a live vote, poll, or question.' : 'No active votes or questions.'}</p>
			{:else}
				<div class="poll-list">
					{#each polls as poll (poll.id)}
						{@const entries = Object.values(poll.responses ?? {})}
						{@const mine = poll.responses?.[myVoterKey]}
						{@const isRevealed = poll.status !== 'open'}
						<section class="poll-card" class:is-open={poll.status === 'open'}>
							<div class="poll-top">
								<span class="poll-kind">{poll.kind === 'vote' ? 'Vote' : poll.kind === 'poll' ? 'Poll' : 'Question'} · {entries.length}</span>
								<span class="poll-state">{poll.status === 'open' ? 'Open' : poll.status === 'revealed' ? 'Revealed' : 'Closed'}</span>
							</div>
							<h3 class="poll-prompt">{poll.prompt}</h3>

							{#if poll.kind === 'question'}
								{#if poll.status !== 'closed'}
									<form
										class="poll-answer-form"
										onsubmit={(e) => {
											e.preventDefault();
											const val = (answerDrafts[poll.id] ?? mine?.text ?? '').trim();
											if (val) void respondPoll(poll.id, '', val);
										}}
									>
										<input
											type="text"
											value={answerDrafts[poll.id] ?? mine?.text ?? ''}
											oninput={(e) => (answerDrafts = { ...answerDrafts, [poll.id]: e.currentTarget.value })}
											placeholder="Your answer…"
											maxlength="400"
										/>
										<button type="submit" class="drawer-mini-btn">{mine ? 'Update' : 'Submit'}</button>
									</form>
								{/if}
								{#if isRevealed && entries.length}
									<ul class="ans-list">
										{#each [...entries].sort((a, b) => (b.upvotes?.length ?? 0) - (a.upvotes?.length ?? 0)) as ent (ent.voterKey)}
											{@const upvoted = (ent.upvotes ?? []).includes(myVoterKey)}
											<li class="ans-row">
												<div class="ans-body"><strong>{ent.name}</strong> {ent.text}</div>
												<button type="button" class="ans-up" class:active={upvoted} onclick={() => upvoteAnswer(poll.id, ent.voterKey)}>▲ {ent.upvotes?.length ?? 0}</button>
											</li>
										{/each}
									</ul>
								{:else if mine}
									<p class="poll-note">Submitted · waiting for reveal</p>
								{/if}
							{:else}
								<div class="poll-opts">
									{#each poll.options as opt (opt)}
										{@const count = entries.filter((e) => e.choice === opt).length}
										{@const pct = entries.length ? Math.round((count / entries.length) * 100) : 0}
										<button
											type="button"
											class="poll-opt"
											class:picked={mine?.choice === opt}
											disabled={poll.status === 'closed'}
											onclick={() => respondPoll(poll.id, opt)}
										>
											{#if isRevealed}
												<span class="poll-bar" style="width:{pct}%"></span>
											{/if}
											<span class="poll-opt-txt">{voteLabel(opt)}</span>
											{#if isRevealed}
												<span class="poll-opt-cnt">{count} ({pct}%)</span>
											{/if}
										</button>
									{/each}
								</div>
								{#if mine && !isRevealed}
									<p class="poll-note">Voted · hidden until reveal</p>
								{/if}
							{/if}

							{#if canManage}
								<div class="poll-admin">
									{#if poll.status === 'open'}
										<button type="button" class="drawer-mini-btn" onclick={() => pollAdmin('poll_reveal', poll.id)}>Reveal</button>
									{/if}
									{#if poll.status !== 'closed'}
										<button type="button" class="drawer-mini-btn" onclick={() => pollAdmin('poll_close', poll.id)}>Close</button>
									{/if}
									<button type="button" class="drawer-mini-btn danger" onclick={() => pollAdmin('poll_delete', poll.id)}>Delete</button>
								</div>
							{/if}
						</section>
					{/each}
				</div>
			{/if}

		{:else if tab === 'slides'}
			{#if adding && (canManage || canAddSlides)}
				<form class="slide-form" onsubmit={saveSlide}>
					<div class="seg-row cols-4" role="group" aria-label="Source type">
						{#each [['article', 'Article'], ['embed', 'X / Link'], ['video', 'Video'], ['image', 'Image']] as [v, label]}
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
							<span>{mediaKey ? 'Uploaded ✓' : `Upload ${kind}`}</span>
						</label>
						<input type="url" bind:value={sourceUrl} placeholder={kind === 'video' ? 'Or video / YouTube URL' : 'Or image URL'} />
					{:else if kind === 'embed'}
						<input type="url" bind:value={sourceUrl} placeholder="X post or HTTPS URL" required />
					{/if}

					<input type="text" bind:value={title} placeholder="Label (optional)" />

					{#if kind === 'article'}
						<textarea rows="4" bind:value={bodyText} placeholder="Article content"></textarea>
					{/if}

					{#if formErr}<p class="form-err">{formErr}</p>{/if}
					<div class="form-actions">
						<button type="submit" class="btn-solid" disabled={busy}>{busy ? 'Saving…' : 'Add to deck'}</button>
					</div>
				</form>
			{/if}

			{#if slides.length}
				{#if !inLobby}
					<div class="deck-cta-row">
						{#if deck.active}
							<button type="button" class="drawer-mini-btn danger" onclick={onStopPresent}>Stop presenting</button>
						{:else}
							<button type="button" class="btn-solid full" onclick={() => onPresentSlide(deck.slideIndex || 0)}>Present deck</button>
						{/if}
					</div>
				{/if}
				<ul class="slide-list">
					{#each slides as s, i (s.id)}
						<li class="slide-item" class:is-current={!inLobby && deck.active && deck.slideIndex === i}>
							<button type="button" class="slide-pick" disabled={inLobby} onclick={() => !inLobby && onPresentSlide(i)}>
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
					<button type="button" class="drawer-mini-btn full" onclick={() => copyLink('guest')}>{copied === 'guest' ? 'Direct link copied ✓' : 'Copy signed link'}</button>
				{/if}
			</div>
			<ul class="people-list">
				<li class="person-row">
					<span class="person-name">{localName} <span class="person-tag">You</span></span>
					<span class="person-state">
						{#if localHand}<span class="tag-pill">Hand</span>{/if}
					</span>
				</li>
				{#each peers as p (p.peerId)}
					<li class="person-row">
						<span class="person-name">{p.name}</span>
						<span class="person-state">
							{#if p.hand}<span class="tag-pill">Hand</span>{/if}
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
		width: 360px;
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
	.drawer-head h2 { font-size: 1rem; margin: 0; }
	.drawer-head-actions { display: flex; align-items: center; gap: 6px; }
	.drawer-close {
		width: 30px; height: 30px; border-radius: 999px; border: 0; background: transparent;
		color: var(--muted); font-size: 1.25rem; line-height: 1; cursor: pointer;
	}
	.drawer-close:hover { background: var(--surface-2); color: var(--fg); }
	.drawer-body {
		flex: 1; min-height: 0; overflow-y: auto; padding: 14px;
		display: flex; flex-direction: column; gap: 12px;
	}
	.drawer-empty { margin: 20px 0; text-align: center; color: var(--muted); font-size: 0.88rem; }
	.drawer-mini-btn {
		border: 1px solid var(--line-strong); background: var(--surface-2); color: var(--fg);
		font: 500 0.78rem/1 var(--sans); padding: 6px 10px; border-radius: 999px;
		cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center;
	}
	.drawer-mini-btn:hover:not(:disabled) { background: var(--surface-3); }
	.drawer-mini-btn:disabled { opacity: 0.45; cursor: not-allowed; }
	.drawer-mini-btn.danger { color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
	.drawer-mini-btn.full { width: 100%; padding: 8px 12px; }
	.btn-solid {
		border: 0; background: var(--primary); color: #fff;
		font: 600 0.82rem/1 var(--sans); padding: 8px 14px; border-radius: 999px; cursor: pointer;
	}
	.btn-solid:hover:not(:disabled) { background: var(--primary-hover); }
	.btn-solid:disabled { opacity: 0.5; cursor: not-allowed; }
	.btn-solid.full { width: 100%; padding: 10px 14px; }

	/* Agenda tab */
	.agenda-editor { display: flex; flex-direction: column; gap: 8px; flex: 1; min-height: 0; }
	.agenda-textarea {
		width: 100%; flex: 1; min-height: 360px; resize: vertical;
		border: 1px solid var(--line-strong); background: #12100e; color: var(--fg);
		border-radius: 10px; padding: 12px; font: 0.88rem/1.55 var(--sans);
	}
	.agenda-save-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
	.agenda-status { font-size: 0.76rem; color: var(--muted); }
	.agenda-view { font-size: 0.9rem; line-height: 1.55; color: var(--fg); display: flex; flex-direction: column; gap: 6px; }
	.agenda-view :global(h3), .agenda-view :global(h4) { margin: 6px 0 2px; font-size: 0.96rem; color: #fff; }
	.agenda-view :global(p) { margin: 0; color: #e4e4e7; }
	.agenda-view :global(.ag-num) { font-weight: 600; color: #fff; margin-top: 6px; }
	.agenda-view :global(.ag-bul) { padding-left: 12px; color: #d4d4d8; font-size: 0.86rem; }
	.agenda-view :global(.ag-gap) { height: 4px; }
	.agenda-view :global(a) { color: #fca5a5; word-break: break-all; }

	/* Votes & Polls tab */
	.poll-list { display: flex; flex-direction: column; gap: 10px; }
	.poll-card {
		background: #201d1a; border: 1px solid var(--line); border-radius: 12px; padding: 12px;
		display: flex; flex-direction: column; gap: 10px;
	}
	.poll-card.is-open { border-color: rgba(220, 38, 38, 0.45); }
	.poll-top { display: flex; justify-content: space-between; font-size: 0.74rem; color: var(--muted); }
	.poll-state { font-weight: 600; color: #fca5a5; }
	.poll-prompt { margin: 0; font-size: 0.94rem; line-height: 1.35; color: #fff; }
	.poll-opts { display: flex; flex-direction: column; gap: 6px; }
	.poll-opt {
		position: relative; overflow: hidden; display: flex; align-items: center; justify-content: space-between;
		gap: 8px; padding: 9px 12px; border-radius: 9px; border: 1px solid var(--line-strong);
		background: #141210; color: var(--fg); font: 500 0.84rem/1.2 var(--sans); cursor: pointer; text-align: left;
	}
	.poll-opt:hover:not(:disabled) { border-color: rgba(255,255,255,0.28); }
	.poll-opt.picked { border-color: var(--primary); background: rgba(220, 38, 38, 0.14); }
	.poll-opt:disabled { cursor: default; }
	.poll-bar { position: absolute; inset: 0 auto 0 0; background: rgba(220, 38, 38, 0.22); pointer-events: none; }
	.poll-opt-txt, .poll-opt-cnt { position: relative; z-index: 1; }
	.poll-opt-cnt { font-size: 0.76rem; color: var(--muted); }
	.poll-note { margin: 0; font-size: 0.76rem; color: var(--muted); }
	.poll-answer-form { display: flex; gap: 6px; }
	.poll-answer-form input {
		flex: 1; min-width: 0; border: 1px solid var(--line-strong); background: #141210; color: var(--fg);
		border-radius: 8px; padding: 7px 10px; font: 0.84rem/1.3 var(--sans);
	}
	.ans-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
	.ans-row {
		display: flex; align-items: center; justify-content: space-between; gap: 8px;
		background: #141210; border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; font-size: 0.82rem;
	}
	.ans-body { min-width: 0; word-break: break-word; }
	.ans-up {
		flex: none; border: 1px solid var(--line-strong); background: #201d1a; color: var(--muted);
		border-radius: 999px; padding: 3px 8px; font: 600 0.74rem/1 var(--sans); cursor: pointer;
	}
	.ans-up.active { border-color: var(--primary); color: #fca5a5; }
	.poll-admin { display: flex; gap: 6px; flex-wrap: wrap; padding-top: 4px; border-top: 1px solid var(--line); }

	/* Slides tab */
	.slide-form {
		display: flex; flex-direction: column; gap: 8px; padding: 12px;
		border-radius: 12px; background: #201d1a; border: 1px solid var(--line);
	}
	.seg-row {
		display: grid; grid-template-columns: repeat(4, 1fr); gap: 3px;
		background: #141210; padding: 3px; border-radius: 9px;
	}
	.seg-row.cols-3 { grid-template-columns: repeat(3, 1fr); }
	.seg-row.cols-4 { grid-template-columns: repeat(4, 1fr); }
	.seg-row button {
		border: 0; background: transparent; color: var(--muted);
		font: 500 0.74rem/1 var(--sans); padding: 6px 4px; border-radius: 7px; cursor: pointer;
	}
	.seg-row button.active { background: var(--surface-3); color: var(--fg); font-weight: 600; }
	.import-row { display: flex; gap: 6px; }
	.import-row input { flex: 1; min-width: 0; }
	.slide-form input, .slide-form textarea, .chat-form input {
		width: 100%; border: 1px solid var(--line-strong); background: #141210; color: var(--fg);
		border-radius: 8px; padding: 7px 10px; font: 0.84rem/1.4 var(--sans);
	}
	.upload-drop {
		display: flex; align-items: center; justify-content: center; padding: 10px;
		border: 1px dashed var(--line-strong); border-radius: 8px; font-size: 0.82rem; color: var(--muted); cursor: pointer;
	}
	.upload-drop input { display: none; }
	.form-err { margin: 0; font-size: 0.8rem; color: #fca5a5; }
	.form-actions { display: flex; justify-content: flex-end; }
	.deck-cta-row { display: flex; gap: 8px; }
	.slide-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
	.slide-item {
		display: flex; align-items: center; gap: 6px; padding: 6px 8px;
		border-radius: 10px; background: #201d1a; border: 1px solid transparent;
	}
	.slide-item.is-current { border-color: var(--primary); background: rgba(220, 38, 38, 0.12); }
	.slide-pick {
		flex: 1; min-width: 0; border: 0; background: transparent; color: inherit;
		display: flex; align-items: center; gap: 10px; text-align: left; cursor: pointer; padding: 4px;
	}
	.slide-pick:disabled { cursor: default; }
	.slide-num {
		width: 22px; height: 22px; border-radius: 6px; background: #141210; color: var(--muted);
		display: grid; place-items: center; font: 600 0.74rem/1 var(--sans); flex: none;
	}
	.slide-info { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
	.slide-name { font-size: 0.84rem; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
	.slide-meta { font-size: 0.72rem; color: var(--muted); }
	.slide-ops { display: flex; gap: 2px; flex: none; }
	.slide-ops button {
		width: 24px; height: 24px; border: 0; border-radius: 6px; background: transparent;
		color: var(--muted); cursor: pointer; font-size: 0.85rem;
	}
	.slide-ops button:hover:not(:disabled) { background: var(--surface-3); color: var(--fg); }
	.slide-ops button:disabled { opacity: 0.3; cursor: default; }

	/* People & Chat & Recordings */
	.link-actions { display: flex; flex-direction: column; gap: 6px; }
	.people-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
	.person-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 9px; background: #201d1a; }
	.person-name { font-size: 0.88rem; }
	.person-tag { font-size: 0.74rem; color: var(--muted); margin-left: 4px; }
	.person-state { display: flex; gap: 4px; }
	.tag-pill { font-size: 0.7rem; padding: 2px 7px; border-radius: 999px; background: var(--surface-3); color: var(--fg); }

	.chat-feed { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 10px; }
	.chat-msg { background: #201d1a; border-radius: 10px; padding: 8px 10px; }
	.chat-head { display: flex; justify-content: space-between; gap: 8px; font-size: 0.76rem; color: var(--muted); margin-bottom: 4px; }
	.chat-head strong { color: var(--fg); }
	.chat-msg p { margin: 0; font-size: 0.86rem; line-height: 1.4; word-break: break-word; }
	.chat-form { display: flex; gap: 6px; margin-top: auto; padding-top: 8px; border-top: 1px solid var(--line); }

	.rec-list { display: flex; flex-direction: column; gap: 12px; }
	.rec-card { background: #201d1a; border: 1px solid var(--line); border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
	.rec-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
	.rec-title { font-size: 0.88rem; display: block; }
	.rec-sub { font-size: 0.74rem; color: var(--muted); margin-top: 2px; }
	.rec-head-btns { display: flex; gap: 4px; flex: none; }
	.track-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
	.track-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; padding: 7px 8px; border-radius: 8px; background: #141210; }
	.track-info { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
	.track-kind { font-size: 0.68rem; font-weight: 600; padding: 2px 6px; border-radius: 5px; background: var(--surface-3); color: var(--fg); }
	.track-name { font-size: 0.8rem; }
	.track-size { font-size: 0.72rem; color: var(--muted); }
	.track-actions { display: flex; gap: 4px; }
	.track-preview { width: 100%; margin-top: 6px; }
	.track-preview video, .track-preview audio { width: 100%; border-radius: 8px; }

	@media (max-width: 820px) {
		.drawer {
			position: fixed; inset: 0 0 74px 0; width: 100%; z-index: 30;
			border-left: 0; border-bottom: 1px solid var(--line);
		}
	}
</style>
