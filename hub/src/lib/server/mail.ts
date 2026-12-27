// Every hub email goes out through Cloudflare Email Sending (the EMAIL binding), from MAIL_FROM.
import { all, batchRun, run } from './db.ts';
import { applyEmailBranding } from './emails.ts';
import { clubBranding } from './website.ts';
import type { Env } from '../types.ts';

export type Recipient = { name: string; email: string };

type Destinations = { to: Recipient; bcc?: Recipient[] } | { to?: undefined; bcc: Recipient[] };

export type Mail = Destinations & {
	cc?: Recipient[];
	subject: string;
	text: string;
	html: string;
	/** Shown in the email log: login, invite, assigned, reminder, digest, test, inbox. */
	kind: string;
	/** Extra headers Cloudflare allows, like In-Reply-To and References on an inbox reply. It sets Message-ID itself. */
	headers?: Record<string, string>;
	/** Files, their content base64. */
	attachments?: { filename: string; content: string; mimeType: string; disposition?: 'attachment' | 'inline'; contentId?: string }[];
};

export type BatchDelivery = { messageId: string; recipients: string[] };

/** messageId: the Message-ID Cloudflare gave the first delivered batch, without brackets. */
export type SendResult = {
	ok: boolean;
	error?: string;
	note?: string;
	messageId?: string;
	deliveries?: BatchDelivery[];
	suppressed?: string[];
	deliveredCount?: number;
	failedCount?: number;
};

/** Cloudflare takes at most 50 addresses per email, to, cc and bcc together. */
export const MAX_RECIPIENTS = 50;
const MAX_SPLIT_CALLS = 60;

/** One email per batch of hidden recipients, each with the same to and cc. */
export function batches(mail: Mail): Mail[] {
	const bcc = mail.bcc ?? [];
	const room = MAX_RECIPIENTS - Number(!!mail.to) - (mail.cc?.length ?? 0);
	if (!bcc.length) return [mail];
	if (room < 1) throw new RangeError(`Too many to/cc recipients (${MAX_RECIPIENTS - room}) to batch bcc`);
	if (bcc.length <= room) return [mail];
	const out: Mail[] = [];
	for (let i = 0; i < bcc.length; i += room) out.push({ ...mail, bcc: bcc.slice(i, i + room) });
	return out;
}

// Cloudflare wants a name with every address object; a plain string is an address with no name.
const address = (r: Recipient) => (r.name ? { name: r.name, email: r.email } : r.email);

const message = (env: Env, mail: Mail, fromName?: string) => ({
	from: { name: fromName || env.MAIL_FROM_NAME, email: env.MAIL_FROM },
	...(mail.to ? { to: address(mail.to), bcc: mail.bcc?.map(address) } : { bcc: mail.bcc.map(address) }),
	cc: mail.cc?.length ? mail.cc.map(address) : undefined,
	replyTo: env.MAIL_FROM,
	subject: mail.subject,
	text: mail.text,
	html: mail.html,
	headers: mail.headers && Object.keys(mail.headers).length ? mail.headers : undefined,
	attachments: mail.attachments?.length
		? mail.attachments.map((a) => ({
				content: a.content,
				filename: a.filename,
				type: a.mimeType,
				disposition: a.disposition ?? ('attachment' as const),
				...(a.contentId ? { contentId: a.contentId } : {})
			}))
		: undefined
});

const norm = (s: string) => s.trim().toLowerCase();
const uniq = (list: string[]) => [...new Set(list.filter(Boolean))];
const batchRecipients = (m: Mail) => uniq([...(m.to ? [m.to] : []), ...(m.cc ?? []), ...(m.bcc ?? [])].map((r) => norm(r.email)));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const isSuppressionError = (err: string) => /\bE_RECIPIENT_SUPPRESSED\b/i.test(err) || /has been suppressed/i.test(err);
export const isSplittableRecipientError = (err: string) => isSuppressionError(err) || /\bE_(?:INVALID|REJECTED|BLOCKED)_RECIPIENT\b/i.test(err) || /invalid recipient/i.test(err);
const allSuppressedError = (n: number) => (n === 1 ? 'This recipient is suppressed (bounced or marked spam).' : `All ${n} recipients are suppressed (bounced or marked spam).`);

type RecordExtras = Pick<SendResult, 'note' | 'messageId' | 'deliveries' | 'suppressed' | 'deliveredCount' | 'failedCount'>;

async function record(env: Env, groups: Mail[], status: 'sent' | 'failed' | 'logged', error: string, extras: RecordExtras = {}): Promise<SendResult> {
	const first = groups[0];
	const visible = uniq(groups.flatMap((g) => [...(g.to ? [g.to] : []), ...(g.cc ?? [])].map((r) => norm(r.email))));
	const bccAll = uniq(groups.flatMap((g) => (g.bcc ?? []).map((r) => norm(r.email))));
	const bcc = bccAll.length ? ` (bcc ${bccAll.length} ${bccAll.length === 1 ? 'person' : 'people'})` : '';
	const to = visible.length ? visible.join(', ') + bcc : `BCC · ${bccAll.length} recipients`;
	// Sign-in emails hold a code; task emails hold signed /done tokens — never store active tokens in email_log.
	const loggedHtml = first.kind === 'login' ? '' : first.html.replace(/(\/done\?t=)[^"'&\s<]+/g, '$1REDACTED');
	await run(
		env.DB,
		'INSERT INTO email_log (to_email, subject, kind, status, error, html, bcc) VALUES (?, ?, ?, ?, ?, ?, ?)',
		to, first.subject, first.kind, status, (error || extras.note || '').slice(0, 500), loggedHtml, bccAll.join(', ')
	);
	if (status === 'failed') console.error(`[mail] ${status} to ${to}: ${error}`);
	return status === 'sent' || status === 'logged' ? { ok: true, ...extras } : { ok: false, error, ...extras };
}

const reason = (e: unknown) => {
	const code = (e as { code?: string })?.code;
	const text = e instanceof Error ? e.message : String(e);
	return code ? `${code}: ${text}` : text;
};

/** Sends one logical email as one or more recipient groups, isolating suppressed BCC recipients via binary split and recording every batch Message-ID. */
export async function sendMailGroups(env: Env, rawGroups: Mail[]): Promise<SendResult> {
	if (!rawGroups.length) return { ok: false, error: 'No recipients to send to.' };
	const branding = rawGroups[0].kind === 'inbox' ? null : await clubBranding(env.DB).catch(() => null);
	const prepared = branding ? rawGroups.map((g) => applyEmailBranding(g, branding)) : rawGroups;
	const fromName = branding?.name || env.MAIL_FROM_NAME;
	if (env.DEV_MODE) {
		const domain = env.MAIL_FROM.split('@')[1] || 'local.test';
		const deliveries = prepared.flatMap((g) => {
			console.log(`[mail] to ${g.to?.email ?? 'BCC recipients'}${g.cc?.length ? ` cc ${g.cc.map((r) => r.email).join(', ')}` : ''}${g.bcc?.length ? ` bcc ${g.bcc.map((r) => r.email).join(', ')}` : ''}: ${g.subject}\n${g.headers ? Object.entries(g.headers).map(([k, v]) => `${k}: ${v}\n`).join('') : ''}${g.text}`);
			return batches(g).map((p) => ({ messageId: `dev-${crypto.randomUUID()}@${domain}`, recipients: batchRecipients(p) }));
		});
		return record(env, prepared, 'logged', '', { messageId: deliveries[0]?.messageId, deliveries, deliveredCount: deliveries.reduce((n, d) => n + d.recipients.length, 0), failedCount: 0 });
	}
	if (!env.EMAIL) return record(env, prepared, 'failed', 'The EMAIL sending binding is missing, so the hub cannot send email.', { deliveredCount: 0, failedCount: prepared.reduce((n, g) => n + batchRecipients(g).length, 0) });
	const allRecips = uniq(prepared.flatMap(batchRecipients));
	const supRows = await all<{ email: string }>(env.DB, 'SELECT email FROM email_suppressions WHERE email IN (SELECT value FROM json_each(?))', JSON.stringify(allRecips)).catch(() => [] as { email: string }[]);
	const knownSuppressed = new Set(supRows.map((r) => norm(r.email)));
	const suppressedSet = new Set<string>(), filtered: Mail[] = [];
	for (const g of prepared) {
		if (allRecips.length <= 1 || !g.bcc?.length) { filtered.push(g); continue; }
		const kept = g.bcc.filter((r) => (knownSuppressed.has(norm(r.email)) ? (suppressedSet.add(norm(r.email)), false) : true));
		if (g.to) filtered.push({ ...g, bcc: kept.length ? kept : undefined });
		else if (kept.length) filtered.push({ ...g, bcc: kept });
	}
	if (!filtered.length) return record(env, prepared, 'failed', allSuppressedError(suppressedSet.size), { suppressed: [...suppressedSet], deliveredCount: 0, failedCount: 0 });

	const deliveries: BatchDelivery[] = [], errors: string[] = [], added: [string, string][] = [], healed: string[] = [];
	let messageId: string | undefined, deliveredCount = 0, failedCount = 0, splits = 0;
	const sendPart = async (part: Mail): Promise<void> => {
		const recipients = batchRecipients(part);
		if (!recipients.length) return;
		try {
			const sent = await env.EMAIL!.send(message(env, part, fromName));
			const mid = sent.messageId.replace(/^<|>$/g, '');
			messageId ??= mid;
			deliveries.push({ messageId: mid, recipients });
			deliveredCount += recipients.length;
			if (recipients.length === 1 && knownSuppressed.has(recipients[0])) healed.push(recipients[0]);
		} catch (e) {
			const err = reason(e), bcc = part.bcc ?? [];
			if (!part.to && !(part.cc?.length) && bcc.length > 1 && isSplittableRecipientError(err) && splits + 2 <= MAX_SPLIT_CALLS) {
				splits += 2;
				const mid = Math.floor(bcc.length / 2);
				await sendPart({ ...part, bcc: bcc.slice(0, mid) });
				await sendPart({ ...part, bcc: bcc.slice(mid) });
				return;
			}
			if (recipients.length === 1 && isSuppressionError(err)) { suppressedSet.add(recipients[0]); added.push([recipients[0], err]); return; }
			failedCount += recipients.length;
			errors.push(err);
		}
	};
	for (const g of filtered) for (const part of batches(g)) await sendPart(part);
	if (added.length || healed.length) {
		await batchRun(env.DB, [
			...added.map(([email, why]) => env.DB.prepare("INSERT OR REPLACE INTO email_suppressions (email, reason, suppressed_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").bind(email, why.slice(0, 300))),
			...healed.map((email) => env.DB.prepare('DELETE FROM email_suppressions WHERE email = ?').bind(email))
		]).catch(() => {});
	}
	const suppressed = [...suppressedSet], extras: RecordExtras = { messageId, deliveries, suppressed, deliveredCount, failedCount };
	if (deliveredCount > 0 && failedCount === 0) {
		const note = suppressed.length ? `Sent to ${plural(deliveredCount, 'recipient')} · ${plural(suppressed.length, 'suppressed address', 'suppressed addresses')} skipped (bounced or marked spam).` : '';
		return record(env, prepared, 'sent', '', { ...extras, ...(note ? { note } : {}) });
	}
	if (deliveredCount > 0) {
		const note = `Partially sent (${deliveredCount} delivered, ${failedCount} failed${suppressed.length ? `, ${suppressed.length} suppressed skipped` : ''}): ${errors[0]}`;
		return record(env, prepared, 'failed', note, { ...extras, note });
	}
	return record(env, prepared, 'failed', errors[0] ?? (added[0]?.[1] || allSuppressedError(suppressed.length)), extras);
}

/** Sends one email (in batches if its hidden list is long) and records it in email_log. */
export const sendMail = (env: Env, mail: Mail): Promise<SendResult> => sendMailGroups(env, [mail]);

/** Sends many emails, one after another. */
export async function sendMails(env: Env, mails: Mail[]): Promise<SendResult[]> {
	const results: SendResult[] = [];
	for (const mail of mails) results.push(await sendMail(env, mail));
	return results;
}

/** Deliver meeting mail privately to the roster, even when the sender appears on it. */
export async function sendMeetingMail(env: Env, people: Recipient[], kind: string, content: Pick<Mail, 'subject' | 'text' | 'html'>) {
	const sender = env.MAIL_FROM.trim().toLowerCase();
	const bcc = people.filter((p) => p.email.trim().toLowerCase() !== sender);
	if (!bcc.length) return { sent: 0, failed: 0, error: '' };
	const result = await sendMail(env, { kind, bcc, ...content });
	return result.ok
		? { sent: result.deliveredCount ?? bcc.length, failed: 0, error: '' }
		: { sent: result.deliveredCount ?? 0, failed: result.failedCount ?? bcc.length, error: result.error ?? 'failed' };
}
