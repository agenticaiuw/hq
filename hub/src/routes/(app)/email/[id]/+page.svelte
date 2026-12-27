<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { enhance } from '$app/forms';
	import { page } from '$app/state';
	import type { SubmitFunction } from '@sveltejs/kit';
	import { mailFrame } from '$lib/actions.js';
	import EmailBodyEditor from '$lib/components/EmailBodyEditor.svelte';
	import { avatarHue, fullDate, initials, listDate, sentEmailHref } from '$lib/ui';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const t = $derived(data.thread);
	const msgs = $derived(data.messages);
	type Msg = (typeof data.messages)[number];
	type Mode = 'reply' | 'all' | 'forward';

	const size = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`);
	const line = (s: string) => s.replace(/\s+/g, ' ').trim();
	const bccList = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);
	const normSubj = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv|wg)(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();
	const nameOf = (m: Msg) => (m.direction === 'out' ? (m.sender ?? 'Someone') : m.from_name || m.from_email);

	let opened = $state<Record<number, boolean>>({});
	const isOpen = (m: Msg, i: number) => opened[m.id] ?? (i === 0 || i === msgs.length - 1 || !!m.error);

	const sentItemHref = (r: { id: number; thread_id: number | null }) => sentEmailHref(r, data.showAuto, data.q);
	const threadItemHref = (id: number) => (data.q ? `/email/${id}?q=${encodeURIComponent(data.q)}` : `/email/${id}`);
	const sentAt = $derived.by(() => {
		if (data.show !== 'sent') return -1;
		const sid = page.url.searchParams.get('sent');
		if (sid && /^\d+$/.test(sid)) {
			const i = data.sent.findIndex((x) => x.id === Number(sid));
			if (i >= 0) return i;
		}
		return data.sent.findIndex((x) => x.thread_id === t.id);
	});
	const at = $derived(data.threads.findIndex((x) => x.id === t.id));
	const stepHref = (delta: -1 | 1) => {
		if (data.show === 'sent') return sentAt >= 0 && data.sent[sentAt + delta] ? sentItemHref(data.sent[sentAt + delta]) : null;
		return at >= 0 && data.threads[at + delta] ? threadItemHref(data.threads[at + delta].id) : null;
	};
	const newerHref = $derived(stepHref(-1));
	const olderHref = $derived(stepHref(1));
	const backHref = $derived.by(() => {
		const p = new URLSearchParams();
		if (data.show === 'sent') (p.set('show', 'sent'), data.showAuto && p.set('auto', '1'));
		else if (t.status === 'done') p.set('show', 'done');
		if (data.q) p.set('q', data.q);
		return `/email${p.size ? `?${p}` : ''}`;
	});
	const actionSuffix = $derived(data.show === 'sent' ? `&show=sent${data.showAuto ? '&auto=1' : ''}` : '');

	let compose = $state<{ mode: Mode; of: number } | null>(null);
	let to = $state(''), cc = $state(''), bcc = $state(''), replySubject = $state('');
	let sameBccOf = $state<number | null>(null), sameBccCount = $state(0);
	let showCc = $state(false), showBcc = $state(false), later = $state(false), sending = $state(false), bodyError = $state('');
	$effect(() => { void t.id; opened = {}; compose = null; bodyError = ''; });
	let formEl = $state<HTMLFormElement>(), toEl = $state<HTMLInputElement>(), bodyRef = $state<EmailBodyEditor>();
	const of = $derived(compose ? msgs.find((m) => m.id === compose!.of) : undefined);
	const subjectChanged = $derived(!!compose && compose.mode !== 'forward' && !!replySubject.trim() && normSubj(replySubject) !== normSubj(t.subject));

	onMount(() => { if (page.url.searchParams.get('reply') === '1' && msgs.length) void start('all', msgs[msgs.length - 1]); });

	async function start(mode: Mode, m: Msg) {
		compose = { mode, of: m.id };
		to = mode === 'forward' ? '' : m.reply.to;
		cc = mode === 'all' ? m.reply.cc : '';
		bcc = '';
		replySubject = mode === 'forward' ? (/^\s*(fwd?|fw)\s*:/i.test(t.subject) ? t.subject : `Fwd: ${t.subject}`) : (/^\s*re\s*:/i.test(t.subject) ? t.subject : `Re: ${t.subject}`);
		const origBcc = mode !== 'forward' && m.bcc_emails ? bccList(m.bcc_emails) : [];
		sameBccOf = origBcc.length && (mode === 'all' || !to) ? m.id : null;
		sameBccCount = sameBccOf ? origBcc.length : 0;
		showCc = !!cc;
		showBcc = !!sameBccOf;
		later = false;
		await tick();
		bodyRef?.reset();
		formEl?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
		mode === 'forward' ? toEl?.focus({ preventScroll: true }) : bodyRef?.focus();
	}

	const submit: SubmitFunction = ({ formData, cancel }) => {
		if (!bodyRef?.packFormData(formData, { allowEmpty: compose?.mode === 'forward', emptyError: 'Write a reply or insert an image before sending.' })) return cancel();
		sending = true;
		return async ({ result, update }) => {
			sending = false;
			if (result.type === 'redirect' && /[?&]ok=/.test(result.location)) (bodyRef?.reset(), (compose = null));
			await update();
		};
	};

	const icons = {
		reply: ['M9 17 4 12 9 7', 'M20 18v-2a4 4 0 0 0-4-4H4'],
		all: ['M7 17 2 12 7 7', 'M12 17 7 12 12 7', 'M22 18v-2a4 4 0 0 0-4-4H7'],
		forward: ['M15 17 20 12 15 7', 'M4 18v-2a4 4 0 0 1 4-4h12'],
		left: ['m15 18-6-6 6-6'],
		right: ['m9 18 6-6-6-6'],
		file: ['M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z', 'M14 2v6h6']
	};
	const replyModes: [Mode, string][] = [['reply', 'Reply'], ['all', 'Reply all'], ['forward', 'Forward']];
</script>

{#snippet icon(paths: string[], px = 18)}
	<svg viewBox="0 0 24 24" width={px} height={px} fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
		{#each paths as d}<path {d} />{/each}
	</svg>
{/snippet}

{#snippet pic(name: string)}
	<span class="pic" style="--hue:{avatarHue(name)}" aria-hidden="true">{initials(name)}</span>
{/snippet}

{#snippet addrLine(label: string, raw: string)}
	{@const addrs = bccList(raw)}
	{#if addrs.length > 4}
		<details class="bcc-fold muted small"><summary>{label}: {addrs.length} recipients</summary><div class="bcc-all">{raw}</div></details>
	{:else}
		<div class="muted small">{label}: {raw || '—'}</div>
	{/if}
{/snippet}

<div class="read card">
	<header class="read-head">
		<div class="tools">
			<a class="btn ghost back" href={backHref}>Back</a>
			{#if t.status === 'open'}
				<form method="post" action="?/done{actionSuffix}"><button class="btn">Done</button></form>
				<form method="post" action="?/unread"><button class="btn ghost">Mark unread</button></form>
			{:else}
				<form method="post" action="?/reopen{actionSuffix}"><button class="btn">Reopen</button></form>
			{/if}
			<span class="steps">
				{#if newerHref}<a class="icon-btn" href={newerHref} title="Newer">{@render icon(icons.left)}</a>{:else}<span class="icon-btn off">{@render icon(icons.left)}</span>{/if}
				{#if olderHref}<a class="icon-btn" href={olderHref} title="Older">{@render icon(icons.right)}</a>{:else}<span class="icon-btn off">{@render icon(icons.right)}</span>{/if}
			</span>
		</div>
		<h2 class="subject">{t.subject}</h2>
	</header>

	<ol class="messages">
		{#each msgs as m, i (m.id)}
			<li class="msg" class:out={m.direction === 'out'} id={i === msgs.length - 1 ? 'end' : undefined}>
				{#if !isOpen(m, i)}
					<button type="button" class="folded" onclick={() => (opened[m.id] = true)}>
						{@render pic(nameOf(m))}
						<strong class="name">{nameOf(m)}</strong>
						<time class="when">{listDate(m.created_at, data.zone)}</time>
						<span class="snip">{line(m.text) || '(no text)'}</span>
					</button>
				{:else}
					<header class="msg-head">
						{@render pic(nameOf(m))}
						<div class="msg-who">
							<strong>{nameOf(m)}</strong>
							{#if m.direction === 'out'}
								<span class="muted small">{m.forward ? 'forwarded' : i === 0 && !m.in_reply_to ? 'sent' : 'replied'} from {m.from_email}</span>
							{:else if m.from_name}
								<span class="muted small">&lt;{m.from_email}&gt;</span>
							{/if}
							{#if m.to_emails || !m.bcc_emails}{@render addrLine('To', m.to_emails)}{/if}
							{#if m.cc_emails}{@render addrLine('Cc', m.cc_emails)}{/if}
							{#if m.bcc_emails}{@render addrLine('Bcc', m.bcc_emails)}{/if}
							{#if m.subject && normSubj(m.subject) !== normSubj(t.subject)}<div class="muted small">Subject: {m.subject}</div>{/if}
						</div>
						<div class="msg-side">
							<div class="acts">
								{#each replyModes as [mode, label]}
									<button type="button" class="icon-btn" title={label} onclick={() => start(mode, m)}>{@render icon(icons[mode])}</button>
								{/each}
							</div>
							<time class="muted small">{fullDate(m.created_at, data.zone)}</time>
						</div>
					</header>
					{#if m.error || m.delivery_note}<p class="flash {m.delivery_note ? 'warn' : 'err'} small">{m.delivery_note || `Not sent: ${m.error}`}</p>{/if}
					{#if m.files.length}
						<ul class="files">
							{#each m.files as f (f.id)}
								<li><a href="/email/file/{f.id}" download={f.name}>{@render icon(icons.file, 20)}<span class="file-name">{f.name}</span><span class="muted small">{size(f.size)}</span></a></li>
							{/each}
						</ul>
					{/if}
					{#if m.frame}
						<iframe class="body-frame" title="Email from {m.from_email}" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc={m.frame} use:mailFrame={{ fold: !m.forward }}></iframe>
					{:else}
						<div class="body-text">{m.text || '(no text)'}</div>
						{#if m.quote}
							<details class="quote"><summary title="Show quoted text">•••</summary><div class="body-text muted">{m.quote}</div></details>
						{/if}
					{/if}
					{#if !compose && i === msgs.length - 1}
						<div class="msg-reply-bar">
							{#each replyModes as [mode, label]}
								<button type="button" class="btn" onclick={() => start(mode, m)}>{@render icon(icons[mode], 16)} {label}</button>
							{/each}
						</div>
					{/if}
				{/if}
			</li>
		{/each}
		{#each data.scheduled as s (s.id)}
			<li class="msg out waiting">
				<header class="msg-head">
					{@render pic(s.sender ?? 'Someone')}
					<div class="msg-who">
						<strong>{s.sender ?? 'Someone'}</strong> <span class="muted small">Scheduled for {fullDate(s.send_at, data.zone)}</span>
						{#if s.to_emails || !s.bcc_emails}{@render addrLine('To', s.to_emails)}{/if}
						{#if s.cc_emails}{@render addrLine('Cc', s.cc_emails)}{/if}
						{#if s.bcc_emails}{@render addrLine('Bcc', s.bcc_emails)}{/if}
					</div>
					<form method="post" action="?/cancel{actionSuffix}" class="msg-side"><input type="hidden" name="scheduled" value={s.id} /><button class="btn ghost">Cancel</button></form>
				</header>
				<div class="body-text">{s.text || '(no text)'}</div>
				{#if s.files.length}
					<ul class="files">
						{#each s.files as f, j (j)}
							<li><span class="file">{@render icon(icons.file, 20)}<span class="file-name">{f.name}</span><span class="muted small">{size(f.size)}</span></span></li>
						{/each}
					</ul>
				{/if}
			</li>
		{/each}
	</ol>

	{#if compose}
		<form class="compose" id="reply" bind:this={formEl} method="post" action="?/send{actionSuffix}" enctype="multipart/form-data" use:enhance={submit}>
			<input type="hidden" name="mode" value={compose.mode === 'forward' ? 'forward' : 'reply'} />
			<input type="hidden" name="of" value={compose.of} />
			<p class="muted small" style="margin:0;">{compose.mode === 'forward' ? 'Forward' : 'Reply'} from {data.from}</p>
			<div class="addr">
				<label for="compose-to">To</label>
				<input id="compose-to" name="to" bind:this={toEl} bind:value={to} required={!bcc.trim() && !sameBccOf} placeholder={sameBccOf ? 'Optional (Bcc)' : ''} autocomplete="off" />
				<span class="toggles">
					{#if !showCc}<button type="button" class="link-btn" onclick={() => (showCc = true)}>Cc</button>{/if}
					{#if !showBcc && !sameBccOf}<button type="button" class="link-btn" onclick={() => (showBcc = true)}>Bcc</button>{/if}
				</span>
			</div>
			{#if showCc}<div class="addr"><label for="compose-cc">Cc</label><input id="compose-cc" name="cc" bind:value={cc} autocomplete="off" /></div>{/if}
			{#if showBcc || sameBccOf}
				<div class="addr bcc-row">
					<label for="compose-bcc">Bcc</label>
					<div class="bcc-box">
						{#if sameBccOf}
							<input type="hidden" name="same_bcc_of" value={sameBccOf} />
							<span class="member-chip">Same Bcc ({sameBccCount}) <button type="button" class="chip-x" onclick={() => ((sameBccOf = null), (sameBccCount = 0))}>×</button></span>
						{/if}
						<input id="compose-bcc" name="bcc" bind:value={bcc} autocomplete="off" placeholder={sameBccOf ? 'Add more Bcc…' : ''} />
					</div>
				</div>
			{/if}
			<div class="addr"><label for="compose-subject">Subject</label><input id="compose-subject" name="subject" bind:value={replySubject} required maxlength={500} autocomplete="off" /></div>
			{#if subjectChanged}<p class="muted small compose-hint">Editing the subject may start a new thread in Gmail or Outlook.</p>{/if}
			{#if compose.mode === 'forward' && of?.files.length}
				<ul class="files">
					{#each of.files as f (f.id)}
						<li><span class="file">{@render icon(icons.file, 20)}<span class="file-name">{f.name}</span><span class="muted small">{size(f.size)}</span></span></li>
					{/each}
				</ul>
			{/if}
			<label class="field"><span>Files <span class="muted small">(under 18 MB)</span></span><input type="file" name="file" multiple /></label>
			{#if t.status === 'open'}<label class="check"><input type="checkbox" name="done" checked /><span>Mark done after sending</span></label>{/if}
			<EmailBodyEditor bind:this={bodyRef} zone={data.zone} placeholder="Write your reply… (⌘B bold, paste or drag images)" bind:bodyError bind:later {sending} sendLabel={sending ? 'Sending…' : 'Send'} scheduleAction="?/schedule{actionSuffix}" onDiscard={() => (compose = null)} />
		</form>
	{/if}
</div>

<style>
	.tools form { display: contents; }
	.messages { list-style: none; margin: 0; padding: 0; }
	.msg { border-bottom: 1px solid var(--line); scroll-margin-top: 90px; }
	.msg.out { background: var(--surface-2); }
	.msg.waiting { border-left: 3px solid var(--warn); }
	.folded { display: grid; grid-template-columns: 36px minmax(0, 1fr) auto; column-gap: 12px; align-items: center; width: 100%; border: 0; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
	.folded .pic { grid-row: 1 / span 2; }
	.folded .name, .folded .snip { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.folded .when { font-size: 12.5px; color: var(--muted); white-space: nowrap; }
	.folded .snip { grid-column: 2 / -1; font-size: 13.5px; color: var(--muted); }
	.acts { display: flex; gap: 2px; }
	.files { list-style: none; display: flex; flex-wrap: wrap; gap: 8px; margin: 0; padding: 0; }
	.files a, .files .file { display: grid; grid-template-columns: auto minmax(0, 1fr); column-gap: 8px; align-items: center; max-width: 260px; padding: 7px 12px 7px 9px; border: 1px solid var(--line-strong); border-radius: 8px; color: inherit; text-decoration: none; }
	.files a:hover { background: var(--surface-3); }
	.files :global(svg) { grid-row: 1 / span 2; color: var(--muted); }
	.file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13.5px; }
	.body-text { white-space: pre-wrap; overflow-wrap: anywhere; }
	.quote > summary { display: inline-block; list-style: none; margin: 2px 0 8px; padding: 0 10px; border-radius: 6px; background: var(--surface-3); font: 700 12px/20px var(--sans); letter-spacing: 2px; cursor: pointer; }
	.quote > summary::-webkit-details-marker { display: none; }
	.msg-reply-bar { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 4px; }
	.msg-reply-bar .btn { min-height: 34px; padding: 0 13px; gap: 6px; }
	.check { display: flex; gap: 8px; align-items: center; }
	.check input { width: auto; min-height: 0; }
</style>
