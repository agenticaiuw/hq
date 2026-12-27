<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { fileLimit } from '$lib/actions.js';
	import EmailBodyEditor from '$lib/components/EmailBodyEditor.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	type Audience = '' | 'members' | 'students';
	type SavedDraft = { to: string; cc: string; bcc: string; audience: Audience; subject: string; html: string; showCc: boolean; showBcc: boolean; images?: { cid: string; name: string; type: string; dataUrl: string }[] };
	const DRAFT_KEY = 'hub:email-draft:new';
	const NEWSLETTER_GROUP = 'agenticaiuw@g-groups.wisc.edu';

	let to = $state(data.initialTo), cc = $state(''), bcc = $state(''), audience = $state<Audience>(''), subject = $state(data.initialSubject);
	let showCc = $state(false), showBcc = $state(false), later = $state(false), previewMode = $state(false), previewHtml = $state('');
	let bodyError = $state(''), draftSaved = $state(false), sending = $state<false | 'send' | 'schedule'>(false);
	let draftReady = false, saveTimer: ReturnType<typeof setTimeout> | null = null;
	let toEl = $state<HTMLInputElement>(), ccEl = $state<HTMLInputElement>(), bccEl = $state<HTMLInputElement>(), subjectEl = $state<HTMLInputElement>(), bodyRef = $state<EmailBodyEditor>();

	const backHref = $derived(data.show === 'open' ? '/email' : `/email?show=${data.show}`);
	const actionSuffix = $derived(data.show === 'open' ? '' : `&show=${data.show}`);
	const hasNewsletter = $derived(to.toLowerCase().includes(NEWSLETTER_GROUP));

	function clearDraft() {
		if (saveTimer) clearTimeout(saveTimer);
		draftSaved = false;
		try { localStorage.removeItem(DRAFT_KEY); } catch {}
	}

	function persistDraftNow() {
		if (!draftReady) return;
		const res = bodyRef?.serialize() ?? { html: '', text: '', activeCids: new Set(), images: [] };
		if (!(to.trim() || cc.trim() || bcc.trim() || audience || subject.trim() || res.text || res.activeCids.size)) return clearDraft();
		const images = res.images.filter((i) => i.dataUrl).map((i) => ({ cid: i.cid, name: i.file.name, type: i.file.type, dataUrl: i.dataUrl! }));
		const payload: SavedDraft = { to, cc, bcc, audience, subject, html: res.html, showCc, showBcc, images };
		try { localStorage.setItem(DRAFT_KEY, JSON.stringify(payload)); draftSaved = true; }
		catch { try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...payload, images: [] })); draftSaved = true; } catch {} }
	}

	function scheduleDraftSave() {
		if (!draftReady) return;
		if (saveTimer) clearTimeout(saveTimer);
		saveTimer = setTimeout(persistDraftNow, 250);
	}

	$effect(() => { void [to, cc, bcc, audience, subject, showCc, showBcc]; scheduleDraftSave(); });

	onMount(() => {
		(async () => {
			if (!data.initialTo && !data.initialSubject) {
				try {
					const raw = localStorage.getItem(DRAFT_KEY);
					if (raw) {
						const d = JSON.parse(raw) as Partial<SavedDraft>;
						if (typeof d.to === 'string') to = d.to;
						if (typeof d.cc === 'string') cc = d.cc;
						if (typeof d.bcc === 'string') bcc = d.bcc;
						if (d.audience === 'members' || d.audience === 'students') audience = d.audience;
						if (typeof d.subject === 'string') subject = d.subject;
						if (d.showCc || d.cc) showCc = true;
						if (d.showBcc || d.bcc) showBcc = true;
						if (typeof d.html === 'string' && d.html.trim()) await bodyRef?.loadDraftHtml(d.html, d.images ?? []);
						draftSaved = true;
					}
				} catch {}
			}
			draftReady = true;
			(!to && !audience ? toEl : !subject ? subjectEl : undefined)?.focus({ preventScroll: true });
			if ((to || audience) && subject) bodyRef?.focus();
		})();
		window.addEventListener('beforeunload', persistDraftNow);
		window.addEventListener('pagehide', persistDraftNow);
		return () => {
			window.removeEventListener('beforeunload', persistDraftNow);
			window.removeEventListener('pagehide', persistDraftNow);
		};
	});
	onDestroy(() => saveTimer && clearTimeout(saveTimer));

	const stripNewsletter = () => (to = to.split(/[,;]+/).map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== NEWSLETTER_GROUP).join(', '));

	async function toggleAudience(kind: 'members' | 'students') {
		audience = audience === kind ? '' : kind;
		if (audience && hasNewsletter) stripNewsletter();
		await tick();
		if (audience) subject ? bodyRef?.focus() : subjectEl?.focus();
	}

	async function toggleNewsletter() {
		if (hasNewsletter) return stripNewsletter();
		audience = '';
		to = to.trim() ? `${to.trim()}, ${NEWSLETTER_GROUP}` : NEWSLETTER_GROUP;
		await tick();
		subject ? bodyRef?.focus() : subjectEl?.focus();
	}

	const recipientSummary = $derived.by(() => {
		const bccParts = [audience === 'members' ? `Official members (${data.memberCount})` : audience === 'students' ? `Students (${data.studentCount})` : '', bcc.trim()].filter(Boolean);
		return [to.trim() && `To: ${to.trim()}`, cc.trim() && `Cc: ${cc.trim()}`, bccParts.length && `Bcc: ${bccParts.join(', ')}`].filter(Boolean) as string[];
	});

	const submit: SubmitFunction = ({ formData, submitter, cancel }) => {
		if (!bodyRef?.packFormData(formData, { fallbackText: '[Image]' })) return cancel();
		sending = submitter?.getAttribute('formaction')?.includes('schedule') ? 'schedule' : 'send';
		return async ({ result, update }) => {
			sending = false;
			if (result.type === 'redirect' && /[?&]ok=/.test(result.location)) clearDraft();
			await update();
		};
	};
</script>

<div class="read card">
	<header class="read-head">
		<div class="head-row">
			<a class="btn ghost back" href={backHref}>Back</a>
			<h2 class="title">New email</h2>
			{#if draftSaved}<span class="muted small">Draft saved</span>{/if}
			<span class="muted small" style="margin-left:auto;">From {data.address}</span>
		</div>
	</header>

	<form class="compose compose-new" method="post" action="?/send{actionSuffix}" enctype="multipart/form-data" use:enhance={submit}>
		{#if !data.configured && !data.dev}<p class="flash err small" style="margin:0;">Email isn’t connected yet: no EMAIL sending binding.</p>{/if}
		<div class="addr">
			<label for="compose-to">To</label>
			<input id="compose-to" name="to" bind:this={toEl} bind:value={to} required={!bcc.trim() && !audience} autocomplete="off" placeholder={audience ? 'Optional (Bcc)' : 'name@example.com'} />
			<span class="toggles">
				{#if !showCc}<button type="button" class="link-btn" onclick={() => ((showCc = true), tick().then(() => ccEl?.focus()))}>Cc</button>{/if}
				{#if !showBcc && !audience}<button type="button" class="link-btn" onclick={() => ((showBcc = true), tick().then(() => bccEl?.focus()))}>Bcc</button>{/if}
			</span>
		</div>
		<div class="quick-groups" role="group" aria-label="Recipient groups">
			{#if data.memberCount > 0}
				<button type="button" class="group-pill" class:active={audience === 'members'} onclick={() => toggleAudience('members')}>
					{audience === 'members' ? `Official members (${data.memberCount}) ✓` : `+ Official members (${data.memberCount})`}
				</button>
			{/if}
			{#if data.studentCount > 0}
				<button type="button" class="group-pill" class:active={audience === 'students'} onclick={() => toggleAudience('students')}>
					{audience === 'students' ? `Students (${data.studentCount}) ✓` : `+ Students (${data.studentCount})`}
				</button>
			{/if}
			<button type="button" class="group-pill" class:active={hasNewsletter} onclick={toggleNewsletter}>{hasNewsletter ? 'Newsletter (all) ✓' : '+ Newsletter (all)'}</button>
		</div>
		{#if showCc}<div class="addr"><label for="compose-cc">Cc</label><input id="compose-cc" name="cc" bind:this={ccEl} bind:value={cc} autocomplete="off" /></div>{/if}
		{#if showBcc || audience}
			<div class="addr bcc-row">
				<label for="compose-bcc">Bcc</label>
				<div class="bcc-box">
					{#if audience}
						<input type="hidden" name="audience" value={audience} />
						<span class="member-chip">
							{audience === 'students' ? `Students (${data.studentCount})` : `Official members (${data.memberCount})`}
							<button type="button" class="chip-x" onclick={() => (audience = '')}>×</button>
						</span>
					{/if}
					<input id="compose-bcc" name="bcc" bind:this={bccEl} bind:value={bcc} autocomplete="off" placeholder={audience ? 'Add more Bcc…' : ''} />
				</div>
			</div>
			{#if audience}<p class="muted small compose-hint">Sent via Bcc so recipients’ addresses stay private; replies in this thread still thread per recipient.</p>{/if}
		{/if}
		<div class="addr"><label for="compose-subject">Subject</label><input id="compose-subject" name="subject" bind:this={subjectEl} bind:value={subject} required maxlength={500} autocomplete="off" /></div>

		{#if previewMode}
			<div class="email-preview-card">
				<div class="preview-meta">
					<div><strong>Agentic AI UW</strong> <span class="muted">&lt;{data.address}&gt;</span></div>
					{#each recipientSummary as line}<div class="muted">{line}</div>{/each}
					<div class="preview-subject">{subject || '(no subject)'}</div>
				</div>
				<div class="preview-body">{#if previewHtml.trim()}{@html previewHtml}{:else}<p class="muted">(empty)</p>{/if}</div>
			</div>
		{/if}

		<label class="field"><span>Files <span class="muted small">(under 18 MB)</span></span><input type="file" name="file" multiple use:fileLimit={18 * 1024 * 1024} /></label>

		<EmailBodyEditor bind:this={bodyRef} zone={data.zone} minHeight={240} showPreview={true} captureDataUrls={true} placeholder="Write your email… (⌘B bold, ⌘I italic, paste or drag images)" bind:previewMode bind:previewHtml bind:bodyError bind:later sending={!!sending} sendLabel={sending === 'send' ? 'Sending…' : 'Send'} scheduleLabel={sending === 'schedule' ? 'Scheduling…' : 'Schedule send'} scheduleAction="?/schedule{actionSuffix}" discardHref={backHref} onDiscard={clearDraft} onChange={scheduleDraftSave} />
	</form>
</div>

<style>
	.head-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
	.title { margin: 0; font: 600 19px/1.36 var(--display); }
	.quick-groups { display: flex; flex-wrap: wrap; gap: 6px; padding-left: 66px; }
	.group-pill { display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--line-strong); background: var(--surface-2); color: var(--muted); font: 500 12.5px/1.2 var(--sans); cursor: pointer; }
	.group-pill.active { color: var(--fg); background: color-mix(in srgb, var(--accent) 18%, var(--surface-2)); border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); }
	.email-preview-card { border-radius: var(--radius-sm); border: 1px solid var(--line-strong); background: var(--bg); overflow: hidden; }
	.preview-meta { padding: 12px 16px; background: var(--surface-2); border-bottom: 1px solid var(--line); font-size: 13px; display: grid; gap: 2px; }
	.preview-subject { margin-top: 4px; font-size: 16px; font-weight: 700; }
	.preview-body { padding: 16px; font: 15px/1.55 var(--sans); overflow-wrap: anywhere; }
	.preview-body :global(img) { display: block; max-width: 100%; height: auto; border-radius: 8px; margin: 10px 0; }
	@media (max-width: 520px) { .quick-groups { padding-left: 0; } }
</style>
