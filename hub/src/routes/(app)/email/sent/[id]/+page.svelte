<script lang="ts">
	import { mailFrame } from '$lib/actions.js';
	import { avatarHue, fullDate, initials, sentEmailHref } from '$lib/ui';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const r = $derived(data.email);
	const at = $derived(data.sent.findIndex((x) => x.id === r.id));
	const newer = $derived(at > 0 ? data.sent[at - 1] : null);
	const older = $derived(at >= 0 && at < data.sent.length - 1 ? data.sent[at + 1] : null);
	const recipients = $derived(r.to.split(',').map((s) => s.trim()).filter(Boolean));
	const sentHref = (item: { id: number; thread_id: number | null }) => sentEmailHref(item, data.showAuto, data.q);
</script>

{#snippet arrow(d: string)}
	<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path {d} /></svg>
{/snippet}

<div class="read card">
	<header class="read-head">
		<div class="tools">
			<a class="btn ghost back" href="/email?show=sent{data.showAuto ? '&auto=1' : ''}">Back</a>
			{#if data.threadId}
				<a class="btn primary" href="/email/{data.threadId}?reply=1#reply">Follow up in thread</a>
				<a class="btn ghost" href="/email/{data.threadId}">Open thread</a>
			{/if}
			<span class="steps">
				{#if newer}<a class="icon-btn" href={sentHref(newer)} title="Newer">{@render arrow('m15 18-6-6 6-6')}</a>{:else}<span class="icon-btn off">{@render arrow('m15 18-6-6 6-6')}</span>{/if}
				{#if older}<a class="icon-btn" href={sentHref(older)} title="Older">{@render arrow('m9 18 6-6-6-6')}</a>{:else}<span class="icon-btn off">{@render arrow('m9 18 6-6-6-6')}</span>{/if}
			</span>
		</div>
		<h2 class="subject">{r.subject}</h2>
	</header>
	<div class="msg">
		<header class="msg-head">
			<span class="pic" style="--hue:{avatarHue(r.to)}" aria-hidden="true">{initials(r.to.split(/[\s,]/)[0])}</span>
			<div class="msg-who">
				<strong>{data.address}</strong>
				{#if recipients.length > 4}
					<details class="bcc-fold muted small"><summary>To: {recipients.length} recipients</summary><div class="bcc-all">{r.to}</div></details>
				{:else}
					<div class="muted small">To: {r.to}</div>
				{/if}
				{#if r.kind !== 'inbox'}<div class="muted small">{r.kind}</div>{/if}
			</div>
			<div class="msg-side">
				{#if r.status !== 'sent'}{@const st = r.status === 'failed' && r.error.startsWith('Partially sent') ? 'partial' : r.status}<span class="pill mail-{st}">{st}</span>{/if}
				<time class="muted small">{fullDate(r.created_at, data.zone)}</time>
			</div>
		</header>
		{#if r.error}<p class="flash {r.status === 'failed' && !r.error.startsWith('Partially sent') ? 'err' : 'warn'} small">{r.error}</p>{/if}
		{#if r.html}
			<iframe class="body-frame" title={r.subject} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc={r.html} use:mailFrame={{ fold: false }}></iframe>
		{:else}
			<p class="empty">Sent before the hub kept copies of emails.</p>
		{/if}
	</div>
</div>
