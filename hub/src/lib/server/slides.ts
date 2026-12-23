import { all, first, run } from './db.ts';
import { sanitizeArticleHtml, type DeckSlide, type SlideKind } from '../meet.ts';
import type { Env } from '../types.ts';

export type SlideOwner = { kind: 'meeting'; id: number } | { kind: 'page'; id: number };

const VALID_SLIDE_KINDS = new Set<SlideKind>(['title', 'article', 'video', 'image', 'embed']);
const MAX_MEDIA_BYTES = 120 * 1024 * 1024;
const ALLOWED_MEDIA_EXT: Record<string, string> = {
	'video/mp4': 'mp4',
	'video/webm': 'webm',
	'video/quicktime': 'mov',
	'audio/webm': 'webm',
	'audio/mp4': 'm4a',
	'audio/mpeg': 'mp3',
	'audio/ogg': 'ogg',
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif'
};

export type SlideInput = {
	kind?: string;
	title?: string;
	subtitle?: string;
	body_html?: string;
	source_url?: string;
	source_label?: string;
	media_key?: string;
	media_type?: string;
	poster_key?: string;
	meta?: Record<string, unknown>;
	position?: number;
};

const ownerCol = (owner: SlideOwner) => (owner.kind === 'meeting' ? 'meeting_id' : 'kb_page_id');
export const slideMediaPrefix = (owner: SlideOwner) =>
	owner.kind === 'meeting' ? `meet-media/${owner.id}/` : `slide-media/page-${owner.id}/`;

export function safeHttpUrl(raw: string): string {
	const t = raw.trim();
	if (!t) return '';
	try {
		const u = new URL(t);
		return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().slice(0, 1000) : '';
	} catch {
		return '';
	}
}

export function sanitizeOwnerMediaKey(owner: SlideOwner, raw: string): string {
	const t = raw.trim();
	if (!t) return '';
	const prefix = slideMediaPrefix(owner);
	if (t.startsWith(prefix) && /^[a-zA-Z0-9._/-]+$/.test(t) && !t.includes('..')) return t;
	return safeHttpUrl(t);
}

export async function listOwnerSlides(db: D1Database, owner: SlideOwner): Promise<DeckSlide[]> {
	const col = ownerCol(owner);
	return all<DeckSlide>(
		db,
		`SELECT * FROM meeting_slides WHERE ${col} = ? ORDER BY position ASC, created_at ASC, id ASC`,
		owner.id
	).catch(() => []);
}

export async function createOwnerSlide(
	db: D1Database,
	owner: SlideOwner,
	authorId: number | null,
	input: SlideInput
): Promise<DeckSlide> {
	const col = ownerCol(owner);
	const kind = VALID_SLIDE_KINDS.has(input.kind as SlideKind) ? (input.kind as SlideKind) : 'title';
	const id = crypto.randomUUID();
	const maxPos = (await first<{ p: number }>(db, `SELECT COALESCE(MAX(position), -1) AS p FROM meeting_slides WHERE ${col} = ?`, owner.id))?.p ?? -1;
	const position = typeof input.position === 'number' && Number.isFinite(input.position) ? Math.max(0, Math.floor(input.position)) : maxPos + 1;
	const title = String(input.title ?? '').trim().slice(0, 240);
	const subtitle = String(input.subtitle ?? '').trim().slice(0, 600);
	const bodyHtml = sanitizeArticleHtml(String(input.body_html ?? '')).slice(0, 180_000);
	const sourceUrl = safeHttpUrl(String(input.source_url ?? ''));
	const sourceLabel = String(input.source_label ?? '').trim().slice(0, 120);
	const mediaKey = sanitizeOwnerMediaKey(owner, String(input.media_key ?? ''));
	const mediaType = String(input.media_type ?? '').trim().slice(0, 80);
	const posterKey = sanitizeOwnerMediaKey(owner, String(input.poster_key ?? ''));
	const metaJson = JSON.stringify(input.meta ?? {}).slice(0, 8000);
	const meetingId = owner.kind === 'meeting' ? owner.id : null;
	const kbPageId = owner.kind === 'page' ? owner.id : null;
	await run(
		db,
		`INSERT INTO meeting_slides (id, meeting_id, kb_page_id, position, kind, title, subtitle, body_html, source_url, source_label, media_key, media_type, poster_key, meta_json, created_by)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		id, meetingId, kbPageId, position, kind, title, subtitle, bodyHtml, sourceUrl, sourceLabel, mediaKey, mediaType, posterKey, metaJson, authorId
	);
	return (await first<DeckSlide>(db, 'SELECT * FROM meeting_slides WHERE id = ?', id))!;
}

export async function updateOwnerSlide(
	db: D1Database,
	owner: SlideOwner,
	slideId: string,
	patch: Omit<SlideInput, 'position'>
): Promise<DeckSlide | null> {
	const col = ownerCol(owner);
	const existing = await first<DeckSlide>(db, `SELECT * FROM meeting_slides WHERE id = ? AND ${col} = ?`, slideId, owner.id);
	if (!existing) return null;
	const kind = patch.kind && VALID_SLIDE_KINDS.has(patch.kind as SlideKind) ? (patch.kind as SlideKind) : existing.kind;
	const title = typeof patch.title === 'string' ? patch.title.trim().slice(0, 240) : existing.title;
	const subtitle = typeof patch.subtitle === 'string' ? patch.subtitle.trim().slice(0, 600) : existing.subtitle;
	const bodyHtml = typeof patch.body_html === 'string' ? sanitizeArticleHtml(patch.body_html).slice(0, 180_000) : existing.body_html;
	const sourceUrl = typeof patch.source_url === 'string' ? safeHttpUrl(patch.source_url) : existing.source_url;
	const sourceLabel = typeof patch.source_label === 'string' ? patch.source_label.trim().slice(0, 120) : existing.source_label;
	const mediaKey = typeof patch.media_key === 'string' ? sanitizeOwnerMediaKey(owner, patch.media_key) : existing.media_key;
	const mediaType = typeof patch.media_type === 'string' ? patch.media_type.trim().slice(0, 80) : existing.media_type;
	const posterKey = typeof patch.poster_key === 'string' ? sanitizeOwnerMediaKey(owner, patch.poster_key) : existing.poster_key;
	const metaJson = patch.meta ? JSON.stringify(patch.meta).slice(0, 8000) : existing.meta_json;
	await run(
		db,
		`UPDATE meeting_slides SET kind = ?, title = ?, subtitle = ?, body_html = ?, source_url = ?, source_label = ?, media_key = ?, media_type = ?, poster_key = ?, meta_json = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
		 WHERE id = ? AND ${col} = ?`,
		kind, title, subtitle, bodyHtml, sourceUrl, sourceLabel, mediaKey, mediaType, posterKey, metaJson, slideId, owner.id
	);
	return first<DeckSlide>(db, `SELECT * FROM meeting_slides WHERE id = ? AND ${col} = ?`, slideId, owner.id);
}

export async function reorderOwnerSlides(db: D1Database, owner: SlideOwner, slideIds: string[]): Promise<void> {
	const col = ownerCol(owner);
	const existing = await listOwnerSlides(db, owner);
	const known = new Set(existing.map((s) => s.id));
	const ordered = slideIds.filter((id) => known.has(id));
	for (const s of existing) if (!ordered.includes(s.id)) ordered.push(s.id);
	if (!ordered.length) return;
	await db.batch(ordered.map((id, i) => db.prepare(`UPDATE meeting_slides SET position = ? WHERE id = ? AND ${col} = ?`).bind(i, id, owner.id)));
}

export async function deleteOwnerSlide(env: Pick<Env, 'DB' | 'FILES'>, owner: SlideOwner, slideId: string): Promise<boolean> {
	const col = ownerCol(owner);
	const existing = await first<DeckSlide>(env.DB, `SELECT * FROM meeting_slides WHERE id = ? AND ${col} = ?`, slideId, owner.id);
	if (!existing) return false;
	await run(env.DB, `DELETE FROM meeting_slides WHERE id = ? AND ${col} = ?`, slideId, owner.id);
	const prefix = slideMediaPrefix(owner);
	for (const k of [existing.media_key, existing.poster_key]) {
		if (k.startsWith(prefix)) await env.FILES.delete(k).catch(() => {});
	}
	return true;
}

function isBlockedHost(hostname: string): boolean {
	const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
	if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
	if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
	if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
	return false;
}

/** Fetches a public article URL and extracts clean, dark-mode readable HTML so presenters can scroll natively inside slides. */
export async function fetchArticleSnapshot(rawUrl: string): Promise<{
	title: string;
	subtitle: string;
	source_label: string;
	source_url: string;
	body_html: string;
}> {
	const urlStr = safeHttpUrl(rawUrl);
	if (!urlStr) throw new Error('Enter a valid https:// article URL.');
	const u = new URL(urlStr);
	if (isBlockedHost(u.hostname)) throw new Error('Private or local addresses cannot be imported.');

	const res = await fetch(urlStr, {
		headers: {
			'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
			Accept: 'text/html,application/xhtml+xml'
		},
		redirect: 'follow'
	});
	if (!res.ok) throw new Error(`Could not fetch article (HTTP ${res.status}).`);
	const finalUrl = res.url || urlStr;
	if (isBlockedHost(new URL(finalUrl).hostname)) throw new Error('Redirected to blocked host.');
	const rawHtml = (await res.text()).slice(0, 1_500_000);

	const title =
		extractMeta(rawHtml, 'og:title') ||
		extractTagText(rawHtml, 'h1') ||
		extractTagText(rawHtml, 'title') ||
		u.hostname;
	const subtitle = extractMeta(rawHtml, 'og:description') || extractMeta(rawHtml, 'description') || '';
	const sourceLabel = extractMeta(rawHtml, 'og:site_name') || u.hostname.replace(/^www\./i, '');
	const ogImage = resolveUrl(extractMeta(rawHtml, 'og:image'), finalUrl);

	const mainMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(rawHtml) || /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(rawHtml) || /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(rawHtml);
	let chunk = mainMatch ? mainMatch[1] : rawHtml;
	chunk = chunk.replace(/<(script|style|noscript|nav|footer|aside|form|svg|button|iframe)\b[\s\S]*?<\/\1>/gi, '');
	chunk = chunk.replace(/\b(src|href)=["']([^"']+)["']/gi, (_, attr: string, val: string) => {
		const abs = resolveUrl(val, finalUrl);
		return abs ? `${attr}="${abs}"` : '';
	});

	let clean = sanitizeArticleHtml(chunk).replace(/\s{3,}/g, ' ').trim();
	if (ogImage && !clean.includes(ogImage)) {
		clean = `<figure><img src="${ogImage}" alt="${title.replace(/"/g, '&quot;')}" /></figure>\n${clean}`;
	}
	if (clean.replace(/<[^>]+>/g, '').trim().length < 40) {
		throw new Error('Could not extract readable text from that page — paste the article text instead.');
	}
	return {
		title: decodeEntities(title).slice(0, 220),
		subtitle: decodeEntities(subtitle).slice(0, 500),
		source_label: decodeEntities(sourceLabel).slice(0, 100),
		source_url: finalUrl.slice(0, 1000),
		body_html: clean.slice(0, 160_000)
	};
}

function decodeEntities(s: string): string {
	return s
		.replace(/&amp;/g, '&')
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
		.replace(/\s+/g, ' ')
		.trim();
}

function extractMeta(html: string, name: string): string {
	const escName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const m =
		new RegExp(`<meta\\b[^>]*?(?:property|name)=["']${escName}["'][^>]*?content=["']([^"']+)["']`, 'i').exec(html) ||
		new RegExp(`<meta\\b[^>]*?content=["']([^"']+)["'][^>]*?(?:property|name)=["']${escName}["']`, 'i').exec(html);
	return m ? decodeEntities(m[1]) : '';
}

function extractTagText(html: string, tag: string): string {
	const m = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(html);
	return m ? decodeEntities(m[1].replace(/<[^>]+>/g, ' ')) : '';
}

function resolveUrl(val: string, base: string): string {
	if (!val || val.startsWith('data:') || val.startsWith('javascript:')) return '';
	try {
		const u = new URL(decodeEntities(val), base);
		return u.protocol === 'https:' ? u.toString() : '';
	} catch {
		return '';
	}
}

export async function saveOwnerSlideMedia(
	env: Pick<Env, 'FILES'>,
	owner: SlideOwner,
	file: File
): Promise<{ key: string; mediaType: string; size: number }> {
	const baseType = (file.type || '').split(';')[0].trim().toLowerCase();
	const ext = ALLOWED_MEDIA_EXT[baseType];
	if (!ext) throw new Error('Unsupported file type. Upload MP4, WebM, MOV, PNG, JPG, WebP, or GIF.');
	if (!file.size || file.size > MAX_MEDIA_BYTES) throw new Error('File must be between 1 B and 120 MB.');
	const key = `${slideMediaPrefix(owner)}${crypto.randomUUID()}.${ext}`;
	await env.FILES.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: baseType } });
	return { key, mediaType: baseType, size: file.size };
}

/** Streams an R2 object with HTTP 206 Range support for smooth video/audio seeking in Chrome & Safari. */
export async function streamR2Object(
	bucket: R2Bucket,
	key: string,
	request: Request,
	opts?: { contentType?: string; downloadName?: string; cacheControl?: string }
): Promise<Response> {
	const rangeHeader = request.headers.get('range');
	if (rangeHeader) {
		const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
		if (m) {
			const head = await bucket.head(key);
			if (!head) return new Response('Not found', { status: 404 });
			const total = head.size;
			if (total === 0) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */0' } });
			let start = m[1] ? Number(m[1]) : 0;
			let end = m[2] ? Number(m[2]) : total - 1;
			if (!m[1] && m[2]) {
				const suffix = Number(m[2]);
				start = Math.max(0, total - suffix);
				end = total - 1;
			}
			if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
				return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
			}
			end = Math.min(end, total - 1);
			const length = end - start + 1;
			const obj = await bucket.get(key, { range: { offset: start, length } });
			if (!obj) return new Response('Not found', { status: 404 });
			const headers = mediaHeaders(opts?.contentType || obj.httpMetadata?.contentType || 'application/octet-stream', length, opts);
			headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
			return new Response(obj.body, { status: 206, headers });
		}
	}
	const obj = await bucket.get(key);
	if (!obj) return new Response('Not found', { status: 404 });
	const headers = mediaHeaders(opts?.contentType || obj.httpMetadata?.contentType || 'application/octet-stream', obj.size, opts);
	return new Response(obj.body, { status: 200, headers });
}

function mediaHeaders(contentType: string, length: number, opts?: { downloadName?: string; cacheControl?: string }): Headers {
	const headers = new Headers({
		'Content-Type': contentType,
		'Content-Length': String(length),
		'Accept-Ranges': 'bytes',
		'Cache-Control': opts?.cacheControl ?? 'private, max-age=3600',
		'X-Content-Type-Options': 'nosniff'
	});
	if (opts?.downloadName) {
		const encoded = encodeURIComponent(opts.downloadName).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
		headers.set('Content-Disposition', `attachment; filename*=UTF-8''${encoded}`);
	}
	return headers;
}
