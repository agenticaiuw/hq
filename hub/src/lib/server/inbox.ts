import PostalMime, { type Address, type Attachment } from 'postal-mime';
import { normalizeSafeUrl, sanitizeHtmlTokens } from '../doc-html.ts';
import { all, first, run } from './db.ts';
import { MAX_RECIPIENTS, sendMailGroups, type Mail, type SendResult } from './mail.ts';
import type { Env } from '../types.ts';

export const REPLY_FILES_LIMIT = 18 * 1024 * 1024;
const BODY_LIMIT = 800_000;

export type InboxThread = { id: number; subject: string; status: 'open' | 'done'; unread: number; last_at: string; who: string; preview: string; count: number; files: number };
export type InboxAttachment = { id: number; message_id: number; name: string; media_type: string; size: number; content_id: string; inline: number };
export type InboxMessage = {
	id: number; thread_id: number; direction: 'in' | 'out'; message_id: string; in_reply_to: string; refs: string;
	from_name: string; from_email: string; reply_to: string; to_emails: string; cc_emails: string; bcc_emails: string;
	subject: string; text: string; html: string; sender: string | null; error: string; delivery_note?: string; created_at: string;
};
export type SentEmail = { id: number; to_email: string; subject: string; kind: string; status: string; error: string; created_at: string; thread_id: number | null };
export type InlineImageInput = { cid: string; name: string; type: string; bytes: ArrayBuffer };
export type SendInput = {
	mode: 'reply' | 'forward' | 'new'; of: number | null; to: string[]; cc: string[]; bcc: string[];
	subject?: string; text: string; html?: string; files: { name: string; type: string; bytes: ArrayBuffer }[]; inlineImages?: InlineImageInput[];
};
export type InboxScheduled = {
	id: number; thread_id: number; mode: 'reply' | 'forward' | 'new'; of_message: number | null;
	to_emails: string; cc_emails: string; bcc_emails: string; subject?: string; text: string; files: string;
	send_at: string; created_by: number | null; sender?: string | null;
};

export function messageIds(header: string | undefined): string[] {
	if (!header) return [];
	const bracketed = [...header.matchAll(/<([^<>\s]+)>/g)].map((m) => m[1]);
	if (bracketed.length) return bracketed;
	const bare = header.trim();
	return bare && !/\s/.test(bare) ? [bare] : [];
}

export const baseSubject = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv|wg)(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();
const mailboxes = (list: Address[] | Address | undefined) => (Array.isArray(list) ? list : list ? [list] : []).flatMap((a) => (a.group ? a.group : [a])).filter((m) => m.address);
const addresses = (list: Address[] | Address | undefined) => mailboxes(list).map((m) => m.address!.toLowerCase());
const clip = (s: string | undefined) => (s ?? '').slice(0, BODY_LIMIT);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export const htmlToText = (html: string) =>
	html
		.replace(/<(head|style|script|title)[^>]*>[\s\S]*?<\/\1>/gi, '')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|h[1-6]|blockquote)>/gi, '\n\n')
		.replace(/<\/(div|li|tr)>/gi, '\n')
		.replace(/<[^>]+>/g, '')
		.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, e: string) =>
			e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e.toLowerCase()] ?? whole)
		)
		.replace(/[ \t]+/g, ' ')
		.replace(/ *\n */g, '\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

const bytesOf = (c: Attachment['content']) => (typeof c === 'string' ? new TextEncoder().encode(c) : c instanceof ArrayBuffer ? new Uint8Array(c) : c);
export const cleanName = (name: string) => name.replace(/[\r\n"\\/]/g, '_').trim().slice(0, 200) || 'file';

type Parsed = Awaited<ReturnType<typeof PostalMime.parse>>;

async function findThread(db: D1Database, email: Parsed, from: string): Promise<number | null> {
	const refs = [...messageIds(email.inReplyTo), ...messageIds(email.references)].slice(-20);
	if (refs.length) {
		const qs = refs.map(() => '?').join(', ');
		const hit = await first<{ thread_id: number }>(db, `SELECT thread_id FROM inbox_messages WHERE message_id IN (${qs}) ORDER BY id DESC LIMIT 1`, ...refs);
		if (hit) return hit.thread_id;
		const batchHit = await first<{ thread_id: number }>(
			db, `SELECT m.thread_id FROM inbox_message_batches b JOIN inbox_messages m ON m.id = b.inbox_message_id WHERE b.rfc_message_id IN (${qs}) ORDER BY b.id DESC LIMIT 1`, ...refs
		).catch(() => null);
		if (batchHit) return batchHit.thread_id;
	}
	const subject = baseSubject(email.subject ?? '');
	const ticketMatch = subject.match(/^([a-z]{2,12}-\d+)\b/);
	if (ticketMatch) {
		const prefix = ticketMatch[1];
		const rows = await all<{ id: number; subject: string }>(db, 'SELECT id, subject FROM inbox_threads WHERE merged_into IS NULL AND lower(subject) LIKE ? ORDER BY id ASC LIMIT 25', `%${prefix}%`);
		const match = rows.find((r) => baseSubject(r.subject).startsWith(`${prefix} `) || baseSubject(r.subject) === prefix);
		if (match) return match.id;
	}
	if (!subject || subject === (email.subject ?? '').trim().toLowerCase()) return null;
	const since = new Date(Date.now() - 60 * 86_400_000).toISOString();
	const rows = await all<{ thread_id: number; subject: string }>(
		db,
		`SELECT m.thread_id, t.subject FROM inbox_messages m JOIN inbox_threads t ON t.id = m.thread_id
		 WHERE t.merged_into IS NULL AND t.last_at > ? AND (lower(m.from_email) = ? OR replace(',' || lower(m.to_emails) || ',' || lower(m.cc_emails) || ',' || lower(m.bcc_emails) || ',', ' ', '') LIKE '%,' || ? || ',%')
		 ORDER BY m.id DESC LIMIT 50`,
		since, from, from
	);
	return rows.find((r) => baseSubject(r.subject) === subject)?.thread_id ?? null;
}

export async function receiveEmail(env: Pick<Env, 'DB' | 'MAIL'>, raw: ArrayBuffer, envelopeFrom = ''): Promise<number> {
	const email = await PostalMime.parse(raw, { attachmentEncoding: 'arraybuffer' });
	const messageId = messageIds(email.messageId)[0] ?? '';
	if (messageId) {
		const seen = await first<{ thread_id: number }>(env.DB, "SELECT thread_id FROM inbox_messages WHERE message_id = ? AND direction = 'in'", messageId);
		if (seen) return seen.thread_id;
	}
	const sender = mailboxes(email.from)[0];
	const fromEmail = (sender?.address ?? envelopeFrom).toLowerCase();
	const subject = (email.subject ?? '').trim().slice(0, 500) || '(no subject)';
	const rawKey = `raw/${crypto.randomUUID()}.eml`;
	await env.MAIL.put(rawKey, raw, { httpMetadata: { contentType: 'message/rfc822' } });

	const child = messageId
		? await first<{ thread_id: number; created_at: string }>(env.DB, 'SELECT thread_id, created_at FROM inbox_messages WHERE in_reply_to = ? ORDER BY created_at, id LIMIT 1', messageId)
		: null;
	let threadId = child?.thread_id ?? (await findThread(env.DB, email, fromEmail));
	const received = Date.now(), sent = Date.parse(email.date ?? '');
	const timestamp = new Date(child ? Math.min(Number.isFinite(sent) ? sent : received, Date.parse(child.created_at) - 1) : received).toISOString();
	if (threadId === null) threadId = (await first<{ id: number }>(env.DB, 'INSERT INTO inbox_threads (subject) VALUES (?) RETURNING id', subject))!.id;

	const msg = await first<{ id: number }>(
		env.DB,
		`INSERT INTO inbox_messages (thread_id, direction, message_id, in_reply_to, refs, from_name, from_email, reply_to, to_emails, cc_emails, subject, text, html, raw_key, created_at)
		 VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		threadId, messageId, messageIds(email.inReplyTo)[0] ?? '', messageIds(email.references).slice(-20).join(' '),
		(sender?.name ?? '').slice(0, 200), fromEmail, addresses(email.replyTo).join(', '), addresses(email.to).join(', '),
		addresses(email.cc).join(', '), subject, clip(email.text?.trim() ? email.text : htmlToText(email.html ?? '')), clip(email.html), rawKey, timestamp
	);

	const files = email.attachments.filter((a) => bytesOf(a.content).byteLength > 0);
	const keys = files.map(() => `att/${crypto.randomUUID()}`);
	await Promise.all(files.map((a, i) => env.MAIL.put(keys[i], bytesOf(a.content), { httpMetadata: { contentType: a.mimeType || 'application/octet-stream' } })));
	if (files.length) {
		await env.DB.batch(files.map((a, i) => env.DB.prepare('INSERT INTO inbox_attachments (message_id, key, name, media_type, size, content_id, inline) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
			msg!.id, keys[i], cleanName(a.filename ?? (a.mimeType.startsWith('image/') ? 'image' : 'file')),
			a.mimeType || 'application/octet-stream', bytesOf(a.content).byteLength, (a.contentId ?? '').replace(/^<|>$/g, ''),
			a.contentId && (a.related || a.disposition === 'inline') ? 1 : 0
		)));
	}
	if (!child) await run(env.DB, "UPDATE inbox_threads SET status = 'open', unread = 1, last_at = max(last_at, ?) WHERE id = ?", timestamp, threadId);
	return threadId;
}

const escLike = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function threadList(db: D1Database, status: 'open' | 'done', query = '') {
	const q = query.trim();
	const where = q
		? `t.merged_into IS NULL AND (t.subject LIKE ?1 ESCAPE '\\' OR EXISTS (
			SELECT 1 FROM inbox_messages m WHERE m.thread_id = t.id AND (
				m.subject LIKE ?1 ESCAPE '\\' OR m.from_name LIKE ?1 ESCAPE '\\' OR m.from_email LIKE ?1 ESCAPE '\\'
				OR m.to_emails LIKE ?1 ESCAPE '\\' OR m.cc_emails LIKE ?1 ESCAPE '\\' OR m.text LIKE ?1 ESCAPE '\\'
			)))`
		: 't.status = ?1 AND t.merged_into IS NULL';
	const rows = await all<InboxThread>(
		db,
		`SELECT t.id, t.subject, t.status, t.unread, t.last_at,
			COALESCE(
				(SELECT CASE
					WHEN m.direction = 'out' THEN COALESCE(mb.name, 'Someone') ||
						CASE
							WHEN lower(ltrim(m.subject)) LIKE 'fwd:%' OR lower(ltrim(m.subject)) LIKE 'fw:%' THEN ' forwarded'
							WHEN m.in_reply_to != '' OR EXISTS (SELECT 1 FROM inbox_messages prev WHERE prev.thread_id = t.id AND (prev.created_at < m.created_at OR (prev.created_at = m.created_at AND prev.id < m.id))) THEN ' replied'
							ELSE ' sent'
						END
					ELSE COALESCE(NULLIF(m.from_name, ''), m.from_email)
				END FROM inbox_messages m LEFT JOIN members mb ON mb.id = m.sent_by WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1),
				(SELECT COALESCE(mb.name, 'Someone') || ' scheduled' FROM inbox_scheduled s LEFT JOIN members mb ON mb.id = s.created_by WHERE s.thread_id = t.id ORDER BY s.send_at, s.id LIMIT 1),
				'Draft'
			) AS who,
			COALESCE(
				(SELECT substr(m.text, 1, 1500) FROM inbox_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1),
				(SELECT substr(s.text, 1, 1500) FROM inbox_scheduled s WHERE s.thread_id = t.id ORDER BY s.send_at, s.id LIMIT 1),
				''
			) AS preview,
			(SELECT COUNT(*) FROM inbox_messages m WHERE m.thread_id = t.id) AS count,
			(SELECT COUNT(*) FROM inbox_attachments a JOIN inbox_messages m ON m.id = a.message_id WHERE m.thread_id = t.id AND a.inline = 0) AS files
		 FROM inbox_threads t WHERE ${where} ORDER BY t.last_at DESC, t.id DESC LIMIT 150`,
		q ? escLike(q) : status
	);
	return rows.map((t) => ({ ...t, preview: splitQuote(t.preview ?? '').text.replace(/\s+/g, ' ').trim().slice(0, 300) }));
}

export const sentList = (db: D1Database, query = '', includeAuto = false) => {
	const q = query.trim();
	const kindWhere = includeAuto ? "e.kind != 'login'" : "e.kind = 'inbox'";
	const threadSub = `CASE WHEN e.kind = 'inbox' THEN (SELECT COALESCE(t.merged_into, m.thread_id) FROM inbox_messages m JOIN inbox_threads t ON t.id = m.thread_id WHERE m.direction = 'out' AND m.subject = e.subject ORDER BY abs(julianday(m.created_at) - julianday(e.created_at)) ASC, m.id DESC LIMIT 1) ELSE NULL END AS thread_id`;
	const search = q ? " AND (e.to_email LIKE ?1 ESCAPE '\\' OR e.subject LIKE ?1 ESCAPE '\\' OR e.kind LIKE ?1 ESCAPE '\\')" : '';
	return all<SentEmail>(db, `SELECT e.id, e.to_email, e.subject, e.kind, e.status, e.error, e.created_at, ${threadSub} FROM email_log e WHERE ${kindWhere}${search} ORDER BY e.created_at DESC, e.id DESC LIMIT 150`, ...(q ? [escLike(q)] : []));
};

export const isForward = (subject: string) => /^\s*(fwd?|fw)\s*:/i.test(subject);

export function splitQuote(text: string): { text: string; quote: string } {
	const lines = text.split('\n');
	const at = (i: number) => lines[i]?.trim() ?? '';
	for (let i = 0; i < lines.length; i++) {
		const l = at(i);
		if (/forwarded message/i.test(l)) break;
		const wrote = /^On\b.{0,250}\bwrote:$/i.test(l) || (/^On\b/.test(l) && l.length < 250 && /\bwrote:$/i.test(at(i + 1)));
		const outlook =
			/^-{2,}\s*Original Message\s*-{2,}$/i.test(l) ||
			(/^_{8,}$/.test(l) && /^From:\s/i.test(at(i + 1))) ||
			(/^From:\s/i.test(l) && at(i - 1) === '' && [1, 2, 3, 4].some((k) => /^(Sent|Date):\s/i.test(at(i + k))));
		const cited = l.startsWith('>') && lines.slice(i).every((x) => !x.trim() || x.trim().startsWith('>')) && !lines.slice(0, i).some((x) => x.trim().startsWith('>'));
		if (!wrote && !outlook && !cited) continue;
		const head = lines.slice(0, i).join('\n').trim();
		return head ? { text: head, quote: lines.slice(i).join('\n').trim() } : { text, quote: '' };
	}
	return { text, quote: '' };
}

export const unreadCount = async (db: D1Database) =>
	(await first<{ n: number }>(db, "SELECT COUNT(*) AS n FROM inbox_threads WHERE status = 'open' AND merged_into IS NULL"))?.n ?? 0;

export const threadById = (db: D1Database, id: number) =>
	first<{ id: number; subject: string; status: 'open' | 'done'; unread: number; last_at: string }>(
		db, 'SELECT * FROM inbox_threads WHERE id = (SELECT coalesce(merged_into, id) FROM inbox_threads WHERE id = ?)', id
	);

export async function threadMessages(db: D1Database, threadId: number) {
	const [messages, files] = await Promise.all([
		all<InboxMessage>(db, 'SELECT m.*, mb.name AS sender FROM inbox_messages m LEFT JOIN members mb ON mb.id = m.sent_by WHERE m.thread_id = ? ORDER BY m.created_at, m.id', threadId),
		all<InboxAttachment>(db, 'SELECT a.id, a.message_id, a.name, a.media_type, a.size, a.content_id, a.inline FROM inbox_attachments a JOIN inbox_messages m ON m.id = a.message_id WHERE m.thread_id = ? ORDER BY a.id', threadId)
	]);
	return messages.map((m) => ({ ...m, files: files.filter((f) => f.message_id === m.id) }));
}

export const attachmentById = (db: D1Database, id: number) =>
	first<InboxAttachment & { key: string; thread_id: number }>(db, 'SELECT a.*, m.thread_id FROM inbox_attachments a JOIN inbox_messages m ON m.id = a.message_id WHERE a.id = ?', id);

export function frameHtml(html: string, files: Pick<InboxAttachment, 'id' | 'content_id'>[]) {
	const byCid = new Map(files.filter((f) => f.content_id).map((f) => [f.content_id.toLowerCase(), f.id]));
	const body = html.replace(/cid:([^"'\s)>]+)/gi, (whole, cid: string) => {
		let key = cid;
		try { key = decodeURIComponent(cid); } catch { /* malformed percent-encoding stays literal */ }
		const id = byCid.get(key.toLowerCase());
		return id ? `/email/file/${id}` : whole;
	});
	const csp = "default-src 'none'; img-src 'self' https: http: data:; style-src 'unsafe-inline' https:; font-src https: data:";
	return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><style>:root{color-scheme:dark;background:#1c1916;color:#f6f1e6;height:auto!important;min-height:0!important;overflow-x:auto!important;overflow-y:hidden!important}body{display:flow-root;margin:0;padding:12px 14px;height:auto!important;min-height:0!important;overflow-y:hidden!important;font-family:system-ui,sans-serif;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>${body}`;
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export function addressList(input: string): string[] | null {
	const parts = input.split(/[,;\s]+/).map((s) => s.trim().replace(/^.*<([^>]+)>$/, '$1').toLowerCase()).filter(Boolean);
	return parts.some((p) => !EMAIL_RE.test(p)) ? null : [...new Set(parts)].slice(0, 30);
}

export async function activeMemberEmails(db: D1Database, excludeEmail = ''): Promise<string[]> {
	const exclude = excludeEmail.trim().toLowerCase();
	const rows = await all<{ email: string }>(db, "SELECT DISTINCT lower(trim(email)) AS email FROM members WHERE active = 1 AND trim(email) != '' ORDER BY email");
	return rows.map((r) => r.email).filter((e) => e && e !== exclude && EMAIL_RE.test(e));
}

export async function studentAudienceEmails(db: D1Database, excludeEmail = ''): Promise<string[]> {
	const exclude = excludeEmail.trim().toLowerCase();
	const [members, nl] = await Promise.all([
		activeMemberEmails(db, exclude),
		all<{ email: string }>(db, "SELECT DISTINCT lower(trim(email)) AS email FROM newsletter WHERE trim(email) != '' AND NOT (lower(sources) LIKE '%forward%' AND lower(sources) NOT LIKE '%;%') ORDER BY email").catch(() => [] as { email: string }[])
	]);
	const set = new Set<string>(members);
	for (const r of nl) if (r.email && r.email !== exclude && EMAIL_RE.test(r.email)) set.add(r.email);
	return [...set].sort();
}

export function replyTargets(messages: Pick<InboxMessage, 'direction' | 'from_email' | 'reply_to' | 'to_emails' | 'cc_emails'>[], ourDomain: string) {
	const ours = (e: string) => e.endsWith(`@${ourDomain}`);
	const last = [...messages].reverse().find((m) => m.direction === 'in') ?? messages[messages.length - 1];
	if (!last) return { to: '', cc: '' };
	const to = last.direction === 'in' ? (last.reply_to || last.from_email).split(', ').filter(Boolean) : last.to_emails.split(', ').filter(Boolean);
	const cc = [...last.to_emails.split(', '), ...last.cc_emails.split(', ')].filter((e) => e && !ours(e) && !to.includes(e));
	return { to: to.join(', '), cc: [...new Set(cc)].join(', ') };
}

const toBase64 = (bytes: ArrayBuffer) => {
	const u8 = new Uint8Array(bytes);
	let out = '';
	for (let i = 0; i < u8.length; i += 0x8000) out += String.fromCharCode(...u8.subarray(i, i + 0x8000));
	return btoa(out);
};

export function recipientsOk(to: string[], cc: string[], bcc: string[]) {
	if (!to.length && !bcc.length) return false;
	const visible = to.length + cc.length;
	return bcc.length ? visible < MAX_RECIPIENTS : visible <= MAX_RECIPIENTS;
}

const asList = (v: unknown) => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const asFiles = (v: unknown) => asList(v).filter((f): f is File => f instanceof File && f.size > 0);

export async function pickedFiles(value: unknown, budget = REPLY_FILES_LIMIT) {
	const files = asFiles(value);
	if (files.reduce((n, f) => n + f.size, 0) > budget) return null;
	return Promise.all(files.map(async (f) => ({ name: f.name || 'file', type: f.type || 'application/octet-stream', bytes: await f.arrayBuffer() })));
}

const SAFE_INLINE_IMAGE_RE = /^image\/(jpeg|png|gif|webp|avif)$/i;

export async function pickedInlineImages(fileVal: unknown, cidVal: unknown, budget = REPLY_FILES_LIMIT): Promise<InlineImageInput[] | null> {
	const rawFiles = asFiles(fileVal);
	const rawCids = asList(cidVal).map((v) => String(v ?? '').trim());
	if (rawFiles.reduce((n, f) => n + f.size, 0) > budget) return null;
	const out: InlineImageInput[] = [], used = new Set<string>();
	for (let i = 0; i < rawFiles.length; i++) {
		const f = rawFiles[i];
		if (f.type && !SAFE_INLINE_IMAGE_RE.test(f.type)) continue;
		const baseCid = (rawCids[i] || `img-${i + 1}`).replace(/[^a-zA-Z0-9._@-]/g, '').slice(0, 80) || `img-${i + 1}`;
		let cid = baseCid;
		for (let k = 2; used.has(cid); k++) cid = `${baseCid}-${k}`;
		used.add(cid);
		out.push({ cid, name: f.name || `image-${i + 1}.png`, type: f.type || 'image/png', bytes: await f.arrayBuffer() });
	}
	return out;
}

const INLINE_IMG_RE = /!\[([^\]]*)\]\(cid:([a-zA-Z0-9._@-]+)\)/g;
const SAFE_LINK_RE = /^https?:\/\/[^\s<>"')]+$|^mailto:[^\s<>"')]+$/i;
const ALLOWED_HTML_TAGS = new Set(['p', 'div', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'hr', 'a', 'img', 'span']);
const COMPOSED_VOID_TAGS = new Set(['br', 'hr', 'img']);
const IMG_STYLE = 'max-width:100%;height:auto;border-radius:8px;display:block;margin:10px 0';

export function sanitizeComposedHtml(rawHtml: string, allowedCids: Set<string>): string {
	return sanitizeHtmlTokens(rawHtml, {
		allowed: ALLOWED_HTML_TAGS,
		voidTags: COMPOSED_VOID_TAGS,
		emitStart(tag, attrs) {
			if (tag === 'br') return '<br>';
			if (tag === 'hr') return '<hr style="border:0;border-top:1px solid #ddd;margin:14px 0">';
			if (tag === 'a') {
				const href = normalizeSafeUrl(attrs.get('href') ?? '', SAFE_LINK_RE);
				return href ? `<a href="${escape(href)}" style="color:#d1121b;text-decoration:underline">` : '<span>';
			}
			if (tag === 'img') {
				const src = (attrs.get('src') ?? '').trim(), cid = src.startsWith('cid:') ? src.slice(4) : '';
				return cid && allowedCids.has(cid) ? `<img src="cid:${escape(cid)}" alt="${escape((attrs.get('alt') ?? '').trim() || 'Image')}" style="${IMG_STYLE}" />` : '';
			}
			if (tag === 'ul' || tag === 'ol') return `<${tag} style="margin:8px 0;padding-left:22px">`;
			if (tag === 'blockquote') return '<blockquote style="margin:8px 0;padding-left:12px;border-left:3px solid #ccc;color:#555">';
			return `<${tag}>`;
		}
	}).trim();
}

function formatInlineHtml(raw: string): string {
	const tokens: string[] = [];
	const s = escape(raw.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label: string, url: string) =>
		SAFE_LINK_RE.test(url) ? `\u0000T${tokens.push(`<a href="${escape(url)}" style="color:#d1121b;text-decoration:underline">${escape(label)}</a>`) - 1}\u0000` : full
	))
		.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
		.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>')
		.replace(/\n/g, '<br>');
	return s.replace(/\u0000T(\d+)\u0000/g, (_, i: string) => tokens[Number(i)] ?? '');
}

export function renderComposedBody(text: string, inlineImages: Pick<InlineImageInput, 'cid' | 'name'>[] = []) {
	const byCid = new Map(inlineImages.map((img) => [img.cid, img])), referenced = new Set<string>();
	let hasRichHtml = inlineImages.length > 0;
	const renderSeg = (seg: string) => {
		let html = '', last = 0;
		for (const m of seg.matchAll(INLINE_IMG_RE)) {
			const idx = m.index ?? 0;
			if (idx > last) html += formatInlineHtml(seg.slice(last, idx));
			const cid = m[2];
			if (byCid.has(cid)) {
				referenced.add(cid);
				html += `<img src="cid:${escape(cid)}" alt="${escape(m[1] || byCid.get(cid)!.name || 'Image')}" style="${IMG_STYLE}" />`;
			} else html += formatInlineHtml(m[0]);
			last = idx + m[0].length;
		}
		return html + (last < seg.length ? formatInlineHtml(seg.slice(last)) : '');
	};
	let bodyHtml = text.split(/\n{2,}/).filter((p) => p.trim()).map((p) => {
		const lines = p.split('\n').filter((l) => l.trim());
		if (lines.length && lines.every((l) => /^[-*]\s+/.test(l.trim()))) {
			hasRichHtml = true;
			return `<ul style="margin:8px 0;padding-left:20px">${lines.map((l) => `<li>${renderSeg(l.trim().replace(/^[-*]\s+/, ''))}</li>`).join('')}</ul>`;
		}
		return `<p>${renderSeg(p)}</p>`;
	}).join('');
	if (/<strong>|<em>|<a href=/.test(bodyHtml)) hasRichHtml = true;
	for (const img of inlineImages) if (!referenced.has(img.cid)) bodyHtml += `<p><img src="cid:${escape(img.cid)}" alt="${escape(img.name)}" style="${IMG_STYLE}" /></p>`;
	const plainText = text
		.replace(INLINE_IMG_RE, (_, alt: string, cid: string) => (byCid.has(cid) ? `[Image: ${alt || byCid.get(cid)!.name}]` : _))
		.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
		.replace(/\*\*([^*\n]+?)\*\*/g, '$1')
		.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, '$1$2');
	return { bodyHtml, plainText, hasRichHtml };
}

const list = (s: string) => s.split(', ').filter(Boolean);
const author = (env: Env, m: InboxMessage) =>
	m.direction === 'in' ? (m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email) : `${env.MAIL_FROM_NAME} <${env.MAIL_FROM}>`;

export type ThreadMessageRef = Pick<InboxMessage, 'id' | 'direction' | 'message_id' | 'in_reply_to' | 'refs'>;
export type BatchLookup = Map<number, Map<string, string>>;
export type ReplyHeaderGroup = { to: string[]; cc: string[]; bcc: string[]; inReplyTo: string; refs: string[] };

export function buildReplyHeadersPlan(
	messages: ThreadMessageRef[],
	of: ThreadMessageRef,
	batchLookup: BatchLookup,
	recipients: { to: string[]; cc: string[]; bcc: string[] }
): { defaultInReplyTo: string; defaultRefs: string[]; groups: ReplyHeaderGroup[] } {
	const byMsgId = new Map<string, ThreadMessageRef>();
	for (const m of messages) {
		if (m.message_id) byMsgId.set(m.message_id, m);
		for (const rfcId of batchLookup.get(m.id)?.values() ?? []) if (rfcId) byMsgId.set(rfcId, m);
	}
	const chain: ThreadMessageRef[] = [], seen = new Set<number>();
	for (let cur: ThreadMessageRef | undefined = of; cur && !seen.has(cur.id) && chain.length < 20; cur = cur.in_reply_to ? byMsgId.get(cur.in_reply_to) : undefined) (seen.add(cur.id), chain.unshift(cur));
	const chainIds = new Set(chain.flatMap((m) => [m.message_id, ...(batchLookup.get(m.id)?.values() ?? [])]).filter(Boolean));
	const externalPrefix = (chain[0]?.refs ?? '').split(' ').filter((r) => r && !chainIds.has(r));
	const defaultRefs = [...new Set([...of.refs.split(' ').filter(Boolean), of.message_id].filter(Boolean))].slice(-20);
	const defaultInReplyTo = of.message_id || '';
	const headersFor = (email: string) => {
		const e = email.trim().toLowerCase(), matched = chain.map((m) => {
			const per = batchLookup.get(m.id);
			return per?.get(e) || ((m.direction === 'in' || !per?.size) ? m.message_id : '');
		}).filter(Boolean);
		return matched.length ? { inReplyTo: matched[matched.length - 1], refs: [...new Set([...externalPrefix, ...matched])].slice(-20) } : { inReplyTo: defaultInReplyTo, refs: defaultRefs };
	};
	const keyOf = (h: { inReplyTo: string; refs: string[] }) => `${h.inReplyTo}\0${h.refs.join(' ')}`;
	const groupBcc = (emails: string[]) => {
		const byKey = new Map<string, ReplyHeaderGroup>();
		for (const email of emails) {
			const h = headersFor(email), k = keyOf(h);
			(byKey.get(k) ?? byKey.set(k, { to: [], cc: [], bcc: [], ...h }).get(k)!).bcc.push(email);
		}
		return [...byKey.values()];
	};
	if (!recipients.to.length && !recipients.cc.length) return { defaultInReplyTo, defaultRefs, groups: groupBcc(recipients.bcc) };
	const primary = recipients.to.length ? headersFor(recipients.to[0]) : { inReplyTo: defaultInReplyTo, refs: defaultRefs };
	const pk = keyOf(primary), primaryBcc: string[] = [], otherBcc: string[] = [];
	for (const email of recipients.bcc) (keyOf(headersFor(email)) === pk ? primaryBcc : otherBcc).push(email);
	return { defaultInReplyTo, defaultRefs, groups: [{ to: recipients.to, cc: recipients.cc, bcc: primaryBcc, ...primary }, ...groupBcc(otherBcc)] };
}

async function loadThreadBatches(db: D1Database, ids: number[]): Promise<BatchLookup> {
	const map: BatchLookup = new Map();
	if (!ids.length) return map;
	const rows = await all<{ inbox_message_id: number; rfc_message_id: string; recipients: string }>(
		db, 'SELECT inbox_message_id, rfc_message_id, recipients FROM inbox_message_batches WHERE inbox_message_id IN (SELECT value FROM json_each(?)) ORDER BY id ASC', JSON.stringify(ids)
	).catch(() => []);
	for (const r of rows) {
		const per = map.get(r.inbox_message_id) ?? map.set(r.inbox_message_id, new Map()).get(r.inbox_message_id)!;
		for (const raw of r.recipients.split(',')) { const e = raw.trim().toLowerCase(); if (e) per.set(e, r.rfc_message_id); }
	}
	return map;
}

export async function sendMessage(env: Env, senderId: number | null, threadId: number, input: SendInput, zone: string): Promise<SendResult> {
	const thread = await threadById(env.DB, threadId);
	if (!thread) return { ok: false, error: 'Thread not found.' };
	if (!recipientsOk(input.to, input.cc, input.bcc)) return { ok: false, error: 'Check the To, Cc and Bcc addresses.' };
	const isNew = input.mode === 'new', forward = input.mode === 'forward';
	const messages = isNew ? [] : await threadMessages(env.DB, threadId);
	const of = isNew ? undefined : (messages.find((m) => m.id === input.of) ?? messages[messages.length - 1]);
	const defaultSubject = isNew
		? thread.subject
		: forward
			? (/^\s*(fwd?|fw)\s*:/i.test(thread.subject) ? thread.subject : `Fwd: ${thread.subject}`)
			: (/^\s*re\s*:/i.test(thread.subject) ? thread.subject : `Re: ${thread.subject}`);
	const subject = (!isNew && input.subject?.trim().slice(0, 500)) || defaultSubject;

	let quoteText = '', quoteHtml = '', forwarded: { key: string; name: string; media_type: string; size: number }[] = [];
	if (of) {
		const when = new Date(of.created_at).toLocaleString('en-US', { timeZone: zone, dateStyle: 'medium', timeStyle: 'short' });
		const quoted = of.text.trim();
		if (forward) {
			const head = [`From: ${author(env, of)}`, `Date: ${when}`, `Subject: ${of.subject}`, `To: ${of.to_emails}`, ...(of.cc_emails ? [`Cc: ${of.cc_emails}`] : [])];
			quoteText = `\n\n---------- Forwarded message ---------\n${head.join('\n')}\n\n${quoted}`;
			quoteHtml = `<div style="margin-top:16px">---------- Forwarded message ---------<br>${head.map(escape).join('<br>')}<br><br>${escape(quoted).replace(/\n/g, '<br>')}</div>`;
			forwarded = await all(env.DB, 'SELECT key, name, media_type, size FROM inbox_attachments WHERE message_id = ? AND inline = 0 ORDER BY id', of.id);
		} else {
			quoteText = `\n\nOn ${when}, ${author(env, of)} wrote:\n${quoted.split('\n').map((l) => `> ${l}`).join('\n')}`;
			quoteHtml = `<p style="color:#666">On ${escape(when)}, ${escape(author(env, of))} wrote:</p><blockquote type="cite" style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${escape(quoted).replace(/\n/g, '<br>')}</blockquote>`;
		}
	}
	const inlineImages = input.inlineImages ?? [];
	const totalNewBytes = input.files.reduce((n, f) => n + f.bytes.byteLength, 0) + inlineImages.reduce((n, f) => n + f.bytes.byteLength, 0);
	if (forwarded.reduce((n, f) => n + f.size, 0) + totalNewBytes > REPLY_FILES_LIMIT) return { ok: false, error: 'The files together have to be under 18 MB.' };

	const carried = (await Promise.all(forwarded.map(async (f) => ({ ...f, bytes: await (await env.MAIL.get(f.key))?.arrayBuffer() })))).filter((f): f is typeof f & { bytes: ArrayBuffer } => !!f.bytes);
	const { bodyHtml: fallbackHtml, plainText, hasRichHtml: fallbackRich } = renderComposedBody(input.text, inlineImages);
	const sanitizedRich = input.html?.trim() ? sanitizeComposedHtml(input.html, new Set(inlineImages.map((img) => img.cid))) : '';
	let bodyHtml = sanitizedRich || fallbackHtml;
	if (sanitizedRich) for (const img of inlineImages) if (!bodyHtml.includes(`cid:${img.cid}`)) bodyHtml += `<p><img src="cid:${escape(img.cid)}" alt="${escape(img.name)}" style="${IMG_STYLE}" /></p>`;
	const appBase = (env.APP_URL || 'https://hub.agenticaiuw.com').replace(/\/$/, '');
	const inlineIds = inlineImages.map(() => crypto.randomUUID()), inlineKeys = inlineIds.map((uid) => `inline/${uid}`);
	await Promise.all(inlineImages.map((img, i) => env.MAIL.put(inlineKeys[i], img.bytes, { httpMetadata: { contentType: img.type || 'image/png' } })));
	for (let i = 0; i < inlineImages.length; i++) bodyHtml = bodyHtml.replaceAll(`src="cid:${escape(inlineImages[i].cid)}"`, `src="${escape(`${appBase}/s/mail-img/${inlineIds[i]}`)}"`);
	const fullHtml = `<div style="font-family:system-ui,sans-serif;line-height:1.55">${bodyHtml}${quoteHtml}</div>`;

	const attachments = [
		...carried.map((f) => ({ filename: cleanName(f.name), content: toBase64(f.bytes), mimeType: f.media_type })),
		...input.files.map((f) => ({ filename: cleanName(f.name), content: toBase64(f.bytes), mimeType: f.type }))
	];
	const base = { subject, text: plainText + quoteText, html: fullHtml, kind: 'inbox', attachments };
	const toMail = (g: ReplyHeaderGroup): Mail => {
		const [to, ...alsoTo] = g.to;
		const cc = [...alsoTo, ...g.cc].map((email) => ({ name: '', email })), bcc = g.bcc.map((email) => ({ name: '', email }));
		const headers = { ...(g.inReplyTo ? { 'In-Reply-To': `<${g.inReplyTo}>` } : {}), ...(g.refs.length ? { References: g.refs.map((r) => `<${r}>`).join(' ') } : {}) };
		return to ? { ...base, to: { name: '', email: to }, cc, bcc, headers } : { ...base, cc, bcc, headers };
	};
	const plan = !isNew && !forward && of
		? buildReplyHeadersPlan(messages, of, await loadThreadBatches(env.DB, messages.map((m) => m.id)), { to: input.to, cc: input.cc, bcc: input.bcc })
		: { defaultInReplyTo: '', defaultRefs: [] as string[], groups: [{ to: input.to, cc: input.cc, bcc: input.bcc, inReplyTo: '', refs: [] as string[] }] };
	const result = await sendMailGroups(env, plan.groups.map(toMail));

	const row = await first<{ id: number }>(
		env.DB,
		`INSERT INTO inbox_messages (thread_id, direction, message_id, in_reply_to, refs, from_name, from_email, to_emails, cc_emails, bcc_emails, subject, text, html, sent_by, error, delivery_note)
		 VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		threadId, result.messageId ?? '', plan.defaultInReplyTo, plan.defaultRefs.join(' '),
		env.MAIL_FROM_NAME, env.MAIL_FROM, input.to.join(', '), input.cc.join(', '), input.bcc.join(', '),
		subject, plainText + (forward ? quoteText : ''), sanitizedRich || fallbackRich ? fullHtml : '', senderId,
		result.ok ? '' : (result.error ?? 'Not sent.'), result.note ?? ''
	);
	if (row && result.deliveries?.length) {
		await env.DB.batch(
			result.deliveries.map((d) => env.DB.prepare('INSERT INTO inbox_message_batches (inbox_message_id, rfc_message_id, recipients) VALUES (?, ?, ?)').bind(row.id, d.messageId, d.recipients.join(', ')))
		).catch(() => {});
	}
	const keys = input.files.map(() => `att/${crypto.randomUUID()}`);
	await Promise.all(input.files.map((f, i) => env.MAIL.put(keys[i], f.bytes, { httpMetadata: { contentType: f.type } })));
	const kept = [
		...carried.map((f) => [f.key, f.name, f.media_type, f.size, '', 0] as const),
		...input.files.map((f, i) => [keys[i], cleanName(f.name), f.type, f.bytes.byteLength, '', 0] as const),
		...inlineImages.map((img, i) => [inlineKeys[i], cleanName(img.name), img.type, img.bytes.byteLength, img.cid, 1] as const)
	];
	if (kept.length) await env.DB.batch(kept.map((k) => env.DB.prepare('INSERT INTO inbox_attachments (message_id, key, name, media_type, size, content_id, inline) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(row!.id, ...k)));
	if (result.ok) await run(env.DB, "UPDATE inbox_threads SET last_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), unread = 0 WHERE id = ?", threadId);
	else if ((result.deliveredCount ?? 0) > 0) await run(env.DB, "UPDATE inbox_threads SET last_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?", threadId);
	return result;
}

export async function sendNewMessage(env: Env, senderId: number | null, subject: string, input: Omit<SendInput, 'mode' | 'of'>, zone: string): Promise<SendResult & { threadId?: number }> {
	const cleanSubject = subject.trim().slice(0, 500);
	if (!cleanSubject) return { ok: false, error: 'Add a subject.' };
	if (!recipientsOk(input.to, input.cc, input.bcc)) return { ok: false, error: 'Check the To, Cc and Bcc addresses.' };
	const totalBytes = input.files.reduce((n, f) => n + f.bytes.byteLength, 0) + (input.inlineImages ?? []).reduce((n, f) => n + f.bytes.byteLength, 0);
	if (totalBytes > REPLY_FILES_LIMIT) return { ok: false, error: 'The files together have to be under 18 MB.' };
	const threadId = (await first<{ id: number }>(env.DB, "INSERT INTO inbox_threads (subject, status, unread) VALUES (?, 'done', 0) RETURNING id", cleanSubject))!.id;
	const result = await sendMessage(env, senderId, threadId, { ...input, mode: 'new', of: null }, zone);
	if (!result.ok) await run(env.DB, "UPDATE inbox_threads SET status = 'open' WHERE id = ?", threadId);
	return { ...result, threadId };
}

type WaitingFile = { key: string; name: string; type: string; size: number; inline?: 1; cid?: string };
const waitingFiles = (s: Pick<InboxScheduled, 'files'>): WaitingFile[] => { try { return JSON.parse(s.files); } catch { return []; } };

export async function scheduleMessage(env: Env, senderId: number, threadId: number, input: SendInput, sendAt: number) {
	const inlineImages = input.inlineImages ?? [];
	const files: WaitingFile[] = [
		...input.files.map((f) => ({ key: `sched/${crypto.randomUUID()}`, name: cleanName(f.name), type: f.type, size: f.bytes.byteLength })),
		...inlineImages.map((img) => ({ key: `sched/${crypto.randomUUID()}`, name: cleanName(img.name), type: img.type, size: img.bytes.byteLength, inline: 1 as const, cid: img.cid }))
	];
	const allBytes = [...input.files, ...inlineImages];
	await Promise.all(allBytes.map((f, i) => env.MAIL.put(files[i].key, f.bytes, { httpMetadata: { contentType: f.type } })));
	await run(
		env.DB,
		'INSERT INTO inbox_scheduled (thread_id, mode, of_message, to_emails, cc_emails, bcc_emails, subject, text, files, send_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
		threadId, input.mode, input.of, input.to.join(', '), input.cc.join(', '), input.bcc.join(', '), (input.subject ?? '').trim().slice(0, 500), input.text, JSON.stringify(files), new Date(sendAt).toISOString(), senderId
	);
}

export async function scheduleNewMessage(env: Env, senderId: number, subject: string, input: Omit<SendInput, 'mode' | 'of'>, sendAt: number) {
	const threadId = (await first<{ id: number }>(env.DB, "INSERT INTO inbox_threads (subject, status, unread) VALUES (?, 'open', 0) RETURNING id", subject.trim().slice(0, 500)))!.id;
	await scheduleMessage(env, senderId, threadId, { ...input, mode: 'new', of: null }, sendAt);
	return threadId;
}

export async function scheduledIn(db: D1Database, threadId: number) {
	const rows = await all<InboxScheduled>(db, 'SELECT s.*, mb.name AS sender FROM inbox_scheduled s LEFT JOIN members mb ON mb.id = s.created_by WHERE s.thread_id = ? ORDER BY s.send_at, s.id', threadId);
	return rows.map(({ files, ...s }) => ({ ...s, files: waitingFiles({ files }).map((f) => ({ name: f.name, size: f.size })) }));
}

export async function cancelScheduled(env: Env, threadId: number, id: number) {
	const row = await first<InboxScheduled>(env.DB, 'DELETE FROM inbox_scheduled WHERE id = ? AND thread_id = ? RETURNING *', id, threadId);
	if (!row) return { canceled: false, deletedThread: false };
	await Promise.all(waitingFiles(row).map((f) => env.MAIL.delete(f.key)));
	const remaining = await first<{ n: number }>(env.DB, 'SELECT (SELECT COUNT(*) FROM inbox_messages WHERE thread_id = ?) + (SELECT COUNT(*) FROM inbox_scheduled WHERE thread_id = ?) AS n', threadId, threadId);
	const deletedThread = !remaining?.n;
	if (deletedThread) await run(env.DB, 'DELETE FROM inbox_threads WHERE id = ?', threadId);
	return { canceled: true, deletedThread };
}

export async function sendDueScheduled(env: Env, now = new Date()) {
	const due = await all<InboxScheduled>(env.DB, 'SELECT * FROM inbox_scheduled WHERE send_at <= ? ORDER BY send_at LIMIT 20', now.toISOString());
	let sent = 0, failed = 0;
	for (const s of due) {
		if (!(await first(env.DB, 'DELETE FROM inbox_scheduled WHERE id = ? RETURNING id', s.id))) continue;
		const files = waitingFiles(s);
		const bodies = await Promise.all(files.map(async (f) => (await env.MAIL.get(f.key))?.arrayBuffer() ?? null));
		const input: SendInput = {
			mode: s.mode === 'forward' ? 'forward' : s.mode === 'new' ? 'new' : 'reply',
			of: s.of_message, to: list(s.to_emails), cc: list(s.cc_emails), bcc: list(s.bcc_emails), subject: s.subject || undefined, text: s.text,
			files: files.flatMap((f, i) => (!f.inline && bodies[i] ? [{ name: f.name, type: f.type, bytes: bodies[i] }] : [])),
			inlineImages: files.flatMap((f, i) => (f.inline && f.cid && bodies[i] ? [{ cid: f.cid, name: f.name, type: f.type, bytes: bodies[i] }] : []))
		};
		const result = await sendMessage(env, s.created_by, s.thread_id, input, env.TIMEZONE);
		if (result.ok) {
			sent++;
			if (input.mode === 'new') await run(env.DB, "UPDATE inbox_threads SET status = 'done' WHERE id = ? AND NOT EXISTS (SELECT 1 FROM inbox_messages WHERE thread_id = ? AND direction = 'in')", s.thread_id, s.thread_id);
		} else {
			failed++;
			await run(env.DB, "UPDATE inbox_threads SET status = 'open', unread = 1 WHERE id = ?", s.thread_id);
		}
		await Promise.all(files.map((f) => env.MAIL.delete(f.key)));
	}
	return { sent, failed };
}

const MONTHS: Record<string, number> = {
	jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
	jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

function toIsoDate(y: number, m: number, d: number): string | null {
	if (y < 2020 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
	const dt = new Date(Date.UTC(y, m - 1, d));
	return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
		? `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : null;
}

export function parseHeaderDate(raw: string): string | null {
	const cleaned = raw.replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
	if (!cleaned) return null;
	let m = cleaned.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
	if (m) return toIsoDate(Number(m[1]), Number(m[2]), Number(m[3]));
	m = cleaned.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/);
	if (m && MONTHS[m[1].toLowerCase()]) return toIsoDate(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]));
	m = cleaned.match(/\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(20\d{2})\b/);
	if (m && MONTHS[m[2].toLowerCase()]) return toIsoDate(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]));
	m = cleaned.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
	return m ? toIsoDate(Number(m[3]) < 100 ? Number(m[3]) + 2000 : Number(m[3]), Number(m[1]), Number(m[2])) : null;
}

export function extractBodyDates(text: string, maxDate?: string): string[] {
	if (!text) return [];
	const dates: string[] = [];
	for (const re of [/^[>\s]*(?:Date|Sent)\s*:\s*(.+)$/gim, /^[>\s]*On\s+([^\n]{6,90}?)\bwrote\s*:/gim]) {
		for (const match of text.matchAll(re)) {
			const d = parseHeaderDate(match[1]);
			if (d && (!maxDate || d <= maxDate)) dates.push(d);
		}
	}
	return dates;
}

export function earliestThreadDate(messages: { created_at: string; text?: string | null }[], fallback = ''): string {
	let maxDate = '';
	const candidates: string[] = [];
	const addIso = (iso: string) => {
		const d = iso.slice(0, 10);
		if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
			candidates.push(d);
			if (!maxDate || d > maxDate) maxDate = d;
		}
	};
	if (fallback) addIso(fallback);
	for (const msg of messages) if (msg.created_at) addIso(msg.created_at);
	for (const msg of messages) if (msg.text) candidates.push(...extractBodyDates(msg.text, maxDate || undefined));
	return candidates.length ? candidates.sort()[0] : '';
}
