import { all, first } from './db.ts';
import { b64url, hmac, timingSafeEqualStr } from './auth.ts';
import { esc } from '../ui.ts';
import type { Env, Viewer } from '../types.ts';

const MiB = 1024 * 1024;
export const UPLOAD_LIMIT = 32 * MiB;
export const FILES_BUDGET = 5 * 1024 * MiB;
const FIXED = new Set(['constitution']);
const INLINE_PREVIEW = /^(image\/(jpeg|png|gif|webp|avif)|text\/(plain|markdown)|application\/pdf)/i;
const enc = new TextEncoder();

export type ClubFile = {
	key: string; name: string; media_type: string; size: number; updated_at: string; team_id: number | null; team_name: string | null;
	team_kind: 'exec' | 'project' | null; uploaded_by: number | null; uploader: string | null; removed_at: string; remover: string | null;
	folder?: string; taken_at?: string; photo_group?: string; show_on_website?: number;
};
export type Place = { id: number | null; name: string; kind: 'exec' | 'project' | null };
export type SharePayload = { kind: 'photos' } | { kind: 'photo-group'; group: string } | { kind: 'photo'; key: string } | { kind: 'meeting'; id: number };

export function formatExifDate(raw: string): string {
	const m = raw.trim().match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
	if (!m) return '';
	const [, y, mo, d, h, mi, s] = m;
	return Number(y) >= 1990 && Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= 31 ? `${y}-${mo}-${d}T${h}:${mi}:${s}` : '';
}

export function extractExifTakenAt(bytes: ArrayBuffer | Uint8Array): string {
	const view = bytes instanceof Uint8Array ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new DataView(bytes);
	if (view.byteLength < 12 || view.getUint16(0, false) !== 0xffd8) return '';
	let off = 2;
	while (off + 4 <= view.byteLength) {
		const marker = view.getUint16(off, false);
		off += 2;
		if (marker === 0xffda || marker === 0xffd9 || (marker & 0xff00) !== 0xff00) break;
		const segLen = view.getUint16(off, false);
		if (segLen < 2 || off + segLen > view.byteLength) break;
		if (marker === 0xffe1 && segLen >= 16 && view.getUint32(off + 2, false) === 0x45786966 && view.getUint16(off + 6, false) === 0) {
			const parsed = parseTiffDate(view, off + 8, off + segLen);
			if (parsed) return parsed;
		}
		off += segLen;
	}
	return '';
}

function parseTiffDate(view: DataView, start: number, limit: number): string {
	if (start + 8 > limit) return '';
	const endian = view.getUint16(start, false), le = endian === 0x4949;
	if ((!le && endian !== 0x4d4d) || view.getUint16(start + 2, le) !== 42) return '';
	let fallback = '', exifOff = 0;
	const readIfd = (pos: number, fn: (tag: number, count: number, valPos: number) => void) => {
		if (pos < 0 || pos + 2 > limit) return;
		const count = view.getUint16(pos, le);
		for (let i = 0; i < count && pos + 2 + (i + 1) * 12 <= limit; i++) {
			const e = pos + 2 + i * 12;
			fn(view.getUint16(e, le), view.getUint32(e + 4, le), e + 8);
		}
	};
	const readAscii = (count: number, valPos: number) => {
		if (count < 19 || count > 64) return '';
		const s = count <= 4 ? valPos : start + view.getUint32(valPos, le);
		if (s < start || s + count > limit) return '';
		let out = '';
		for (let i = 0; i < count; i++) { const c = view.getUint8(s + i); if (!c) break; out += String.fromCharCode(c); }
		return formatExifDate(out);
	};
	readIfd(start + view.getUint32(start + 4, le), (tag, count, valPos) => {
		if (tag === 0x8769) exifOff = view.getUint32(valPos, le);
		else if (tag === 0x0132 && !fallback) fallback = readAscii(count, valPos);
	});
	if (exifOff > 0) {
		let orig = '', dig = '';
		readIfd(start + exifOff, (tag, count, valPos) => {
			if (tag === 0x9003 && !orig) orig = readAscii(count, valPos);
			else if (tag === 0x9004 && !dig) dig = readAscii(count, valPos);
		});
		if (orig || dig) return orig || dig;
	}
	return fallback;
}

const isExec = (v: Viewer) => v.role === 'exec';
export const canSeeFile = (v: Viewer, f: Pick<ClubFile, 'team_id' | 'team_kind'>) => f.team_id === null || isExec(v) || (f.team_kind === 'project' && v.teamIds.has(f.team_id));
export const canRemoveFile = (v: Viewer, f: Pick<ClubFile, 'key' | 'team_id' | 'uploaded_by'>) => !FIXED.has(f.key) && (isExec(v) || f.uploaded_by === v.id || (f.team_id !== null && v.leadOf.has(f.team_id)));

export async function uploadPlaces(db: D1Database, v: Viewer): Promise<Place[]> {
	const teams = await all<{ id: number; name: string; kind: 'exec' | 'project' }>(db, 'SELECT id, name, kind FROM teams WHERE archived = 0 ORDER BY kind, name COLLATE NOCASE');
	return isExec(v) ? [{ id: null, name: 'Whole club', kind: null }, ...teams] : teams.filter((t) => t.kind === 'project' && v.teamIds.has(t.id));
}

const SELECT = `SELECT f.key, f.name, f.media_type, f.size, f.updated_at, f.team_id, t.name AS team_name, t.kind AS team_kind, f.uploaded_by, up.name AS uploader, f.removed_at, rm.name AS remover FROM club_files f LEFT JOIN teams t ON t.id = f.team_id LEFT JOIN members up ON up.id = f.uploaded_by LEFT JOIN members rm ON rm.id = f.removed_by`;

export async function visibleFiles(db: D1Database, v: Viewer) {
	const rows = (await all<ClubFile>(db, `${SELECT} WHERE f.removed_at = '' ORDER BY t.name COLLATE NOCASE, f.name COLLATE NOCASE`)).filter((f) => canSeeFile(v, f));
	const groups = new Map<string, { place: Place; files: ClubFile[] }>();
	for (const f of rows) {
		const k = f.team_id === null ? 'club' : String(f.team_id);
		if (!groups.has(k)) groups.set(k, { place: { id: f.team_id, name: f.team_name ?? 'Whole club', kind: f.team_kind }, files: [] });
		groups.get(k)!.files.push(f);
	}
	return [...groups.values()].sort((a, b) => (a.place.id === null ? -1 : b.place.id === null ? 1 : 0));
}

export const fileByKey = (db: D1Database, key: string) => first<ClubFile>(db, `${SELECT} WHERE f.key = ?`, key);
export const dispositionName = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));

export async function addFiles(env: Pick<Env, 'DB' | 'FILES'>, uploader: number | null, team: number | null, files: { name: string; type: string; bytes: ArrayBuffer; takenAt?: string }[], folder = '', photoGroup = '') {
	const total = files.reduce((s, f) => s + f.bytes.byteLength, 0);
	const used = (await first<{ n: number }>(env.DB, 'SELECT COALESCE(SUM(size), 0) AS n FROM club_files'))?.n ?? 0;
	if (used + total > FILES_BUDGET) return false;
	const keys = files.map(() => crypto.randomUUID());
	const takenList = files.map((f) => f.takenAt || (/^image\/jpe?g$/i.test(f.type) ? extractExifTakenAt(f.bytes) : ''));
	await Promise.all(files.map((f, i) => env.FILES.put(keys[i], f.bytes, { httpMetadata: { contentType: f.type } })));
	const cleanFolder = folder.trim().slice(0, 80), cleanGroup = photoGroup.trim().slice(0, 100);
	const hasMeta = !!(cleanFolder || cleanGroup || takenList.some(Boolean));
	try {
		await env.DB.batch(
			files.map((f, i) =>
				hasMeta
					? env.DB.prepare('INSERT INTO club_files (key, name, media_type, size, team_id, uploaded_by, folder, taken_at, photo_group) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(keys[i], f.name, f.type, f.bytes.byteLength, team, uploader, cleanFolder, takenList[i], cleanGroup)
					: env.DB.prepare('INSERT INTO club_files (key, name, media_type, size, team_id, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)').bind(keys[i], f.name, f.type, f.bytes.byteLength, team, uploader)
			)
		);
	} catch (e) { await env.FILES.delete(keys); throw e; }
	return true;
}

export async function fileResponse(env: Pick<Env, 'FILES'>, file: Pick<ClubFile, 'key' | 'name' | 'media_type'>, opts?: { inline?: boolean }) {
	const object = await env.FILES.get(file.key);
	if (!object) return new Response('File unavailable.', { status: 500 });
	const showInline = !!opts?.inline && INLINE_PREVIEW.test(file.media_type);
	return new Response(object.body, {
		headers: {
			'Content-Type': file.media_type, 'Content-Length': String(object.size),
			'Content-Disposition': `${showInline ? 'inline' : 'attachment'}; filename*=UTF-8''${dispositionName(file.name)}`,
			'Content-Security-Policy': "sandbox; default-src 'none'",
			...(showInline ? { 'Cache-Control': 'private, max-age=86400' } : {})
		}
	});
}

function unb64url(str: string): Uint8Array | null {
	try {
		const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + (str.length % 4 ? '='.repeat(4 - (str.length % 4)) : ''));
		return Uint8Array.from(bin, (c) => c.charCodeAt(0));
	} catch { return null; }
}
const signShare = (secret: string, data: string) => hmac(secret, `share:${data}`);

export async function createShareToken(secret: string, payload: SharePayload) {
	const body = b64url(enc.encode(JSON.stringify(payload)));
	return `${body}.${await signShare(secret, body)}`;
}

export async function verifyShareToken(secret: string, token: string): Promise<SharePayload | null> {
	const dot = token.indexOf('.');
	if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
	const body = token.slice(0, dot), sig = token.slice(dot + 1);
	if (!body || !sig || !timingSafeEqualStr(sig, await signShare(secret, body))) return null;
	const bytes = unb64url(body);
	if (!bytes) return null;
	try { const p = JSON.parse(new TextDecoder().decode(bytes)) as SharePayload; return p && typeof p.kind === 'string' ? p : null; } catch { return null; }
}

export const isLinkPreviewBot = (ua: string | null) =>
	Boolean(ua && /Discordbot|Twitterbot|Slackbot|facebookexternalhit|LinkedInBot|WhatsApp|TelegramBot|Applebot|Embedly|Pinterest|iMessageLinkPreview/i.test(ua));

export function renderOgHtml(opts: { title: string; description: string; url: string; image?: string; siteName?: string }): Response {
	const site = opts.siteName ?? 'Agentic AI UW Hub';
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(opts.title)}</title><meta property="og:site_name" content="${esc(site)}"><meta property="og:type" content="website"><meta property="og:title" content="${esc(opts.title)}"><meta property="og:description" content="${esc(opts.description)}"><meta property="og:url" content="${esc(opts.url)}"><meta name="theme-color" content="#c5050c">${opts.image ? `<meta property="og:image" content="${esc(opts.image)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${esc(opts.image)}">` : '<meta name="twitter:card" content="summary">'}<meta name="twitter:title" content="${esc(opts.title)}"><meta name="twitter:description" content="${esc(opts.description)}"></head><body><p>${esc(opts.title)} — <a href="${esc(opts.url)}">${esc(opts.url)}</a></p></body></html>`;
	return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', Vary: 'User-Agent, Cookie' } });
}

export function formatPhotoDayDate(takenAt: string, updatedAt: string): string {
	const m = (takenAt || updatedAt || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
	if (!m) return '';
	const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
	return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}
