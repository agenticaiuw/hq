import type { RequestEvent } from '@sveltejs/kit';
import { all, first, loadViewer, memberByEmail, run, viewerFromRows, type ViewerTeamRow } from './db.ts';
import type { Env, Member, Viewer } from '../types.ts';

type Event = Pick<RequestEvent, 'cookies' | 'url' | 'request' | 'locals'>;
const SESSION_COOKIE = 'hub_session', SESSION_DAYS = 60, CODE_MINUTES = 10, CODES_PER_HOUR = 5, CODE_ATTEMPTS = 5, ACTION_DAYS = 30;
const enc = new TextEncoder();

export function b64url(bytes: ArrayBuffer | Uint8Array) {
	let s = '';
	for (const b of bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function hmac(secret: string, data: string) {
	const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

export function timingSafeEqualStr(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
export const sha256 = async (value: string) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(value)));

export async function memberForLogin(env: Env, email: string): Promise<Member | null> {
	const normalized = email.trim().toLowerCase();
	const existing = await memberByEmail(env.DB, normalized);
	if (existing) return existing.active ? existing : null;
	const admins = env.ADMIN_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
	if (!admins.includes(normalized)) return null;
	await run(env.DB, "INSERT INTO members (name, email, role) VALUES (?, ?, 'exec')", normalized.split('@')[0], normalized);
	return memberByEmail(env.DB, normalized);
}

const codeHash = (env: Env, memberId: number, code: string) => hmac(env.APP_SECRET, `login:${memberId}:${code}`);

export async function createLoginCode(env: Env, member: Member) {
	const recent = await first<{ n: number }>(env.DB, 'SELECT COUNT(*) AS n FROM login_codes WHERE member_id = ? AND created_at > ?', member.id, new Date(Date.now() - 3_600_000).toISOString());
	if ((recent?.n ?? 0) >= CODES_PER_HOUR) return null;
	const n = new Uint32Array(1);
	do crypto.getRandomValues(n); while (n[0] >= 4_294_000_000);
	const code = String(n[0] % 1_000_000).padStart(6, '0');
	await run(env.DB, 'INSERT INTO login_codes (member_id, code_hash, expires_at) VALUES (?, ?, ?)', member.id, await codeHash(env, member.id, code), new Date(Date.now() + CODE_MINUTES * 60_000).toISOString());
	return code;
}

export async function useLoginCode(env: Env, email: string, code: string) {
	if (!/^\d{6}$/.test(code)) return null;
	const member = await memberByEmail(env.DB, email);
	if (!member?.active) return null;
	const now = new Date().toISOString();
	const tried = await all<{ id: number; code_hash: string }>(env.DB, 'UPDATE login_codes SET attempts = attempts + 1 WHERE member_id = ? AND used_at IS NULL AND expires_at > ? AND attempts < ? RETURNING id, code_hash', member.id, now, CODE_ATTEMPTS);
	const hash = await codeHash(env, member.id, code);
	if (!tried.some((t) => t.code_hash === hash)) return null;
	const used = await run(env.DB, 'UPDATE login_codes SET used_at = ? WHERE member_id = ? AND used_at IS NULL', now, member.id);
	return used.meta.changes ? member : null;
}

const cookieDomain = (e: Event) => (!e.locals.env.DEV_MODE && (e.url.hostname === 'agenticaiuw.com' || e.url.hostname.endsWith('.agenticaiuw.com')) ? 'agenticaiuw.com' : undefined);
const setSessionCookie = (e: Event, token: string, expires: Date) => e.cookies.set(SESSION_COOKIE, token, { path: '/', domain: cookieDomain(e), httpOnly: true, secure: e.url.protocol === 'https:', sameSite: 'lax', expires });
const bearerToken = (request: Request) => /^Bearer\s+(\S+)$/i.exec(request.headers.get('Authorization') ?? '')?.[1];
const sessionLookup = async (db: D1Database, token: string | undefined) =>
	token ? first<Member>(db, 'SELECT m.* FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? AND m.active = 1', await sha256(token), new Date().toISOString()) : null;

async function sessionViewerLookup(db: D1Database, token: string | undefined): Promise<Viewer | null> {
	if (!token) return null;
	const hash = await sha256(token), now = new Date().toISOString();
	try {
		const row = await first<Member & { _teams?: string }>(
			db,
			`SELECT m.*, (
				SELECT json_group_array(json_object(
					'team_id', x.team_id,
					'is_lead', (x.is_lead AND t.archived = 0),
					'can_manage_page', (COALESCE(x.can_manage_page, 0) AND t.archived = 0),
					'name', t.name,
					'is_business', COALESCE(t.is_business, 0)
				))
				FROM team_members x JOIN teams t ON t.id = x.team_id WHERE x.member_id = m.id
			) AS _teams
			 FROM sessions s JOIN members m ON m.id = s.member_id
			 WHERE s.token_hash = ? AND s.expires_at > ? AND m.active = 1`,
			hash, now
		);
		if (!row) return null;
		const { _teams, ...member } = row;
		const parsed = _teams ? (JSON.parse(_teams) as ViewerTeamRow[]).filter((r) => r && r.team_id != null) : [];
		return viewerFromRows(member as Member, parsed);
	} catch {
		const member = await first<Member>(db, 'SELECT m.* FROM sessions s JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ? AND m.active = 1', hash, now);
		return member ? loadViewer(db, member) : null;
	}
}

export async function newSessionToken(env: Env, memberId: number) {
	const token = randomToken(), expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
	await run(env.DB, 'INSERT INTO sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)', await sha256(token), memberId, expires.toISOString());
	return { token, expires };
}

export async function startSession(e: Event, memberId: number) {
	const { token, expires } = await newSessionToken(e.locals.env, memberId);
	setSessionCookie(e, token, expires);
}

export const bearerMember = (e: Event) => sessionLookup(e.locals.env.DB, bearerToken(e.request));
export const sessionMember = (e: Event) => sessionLookup(e.locals.env.DB, e.cookies.get(SESSION_COOKIE));
export const bearerViewer = (e: Event) => sessionViewerLookup(e.locals.env.DB, bearerToken(e.request));
export const sessionViewer = (e: Event) => sessionViewerLookup(e.locals.env.DB, e.cookies.get(SESSION_COOKIE));

export async function endBearerSession(e: Event) {
	const token = bearerToken(e.request);
	if (token) await run(e.locals.env.DB, 'DELETE FROM sessions WHERE token_hash = ?', await sha256(token));
}

export async function shareSession(e: Event) {
	const token = e.cookies.get(SESSION_COOKIE);
	if (!token || !cookieDomain(e)) return;
	const s = await first<{ expires_at: string }>(e.locals.env.DB, 'SELECT expires_at FROM sessions WHERE token_hash = ?', await sha256(token));
	if (s) setSessionCookie(e, token, new Date(s.expires_at));
}

export async function endSession(e: Event) {
	const token = e.cookies.get(SESSION_COOKIE);
	if (token) await run(e.locals.env.DB, 'DELETE FROM sessions WHERE token_hash = ?', await sha256(token));
	e.cookies.delete(SESSION_COOKIE, { path: '/', secure: e.url.protocol === 'https:' });
	const domain = cookieDomain(e);
	if (domain) e.cookies.delete(SESSION_COOKIE, { path: '/', domain, secure: e.url.protocol === 'https:' });
}

export const safeRedirect = (path: unknown, fallback = '/') =>
	typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') && !path.startsWith('/\\') ? path : fallback;

export async function signDoneLink(env: Env, taskId: number, memberId: number) {
	const payload = `${taskId}.${memberId}.${Math.floor(Date.now() / 1000) + ACTION_DAYS * 86_400}`;
	return `${payload}.${await hmac(env.APP_SECRET, `done:${payload}`)}`;
}

export async function verifyDoneLink(env: Env, token: string) {
	const [taskId, memberId, exp, sig, extra] = token.split('.');
	if (extra !== undefined || !sig || !/^\d+$/.test(taskId) || !/^\d+$/.test(memberId) || !/^\d+$/.test(exp) || Number(exp) < Date.now() / 1000) return null;
	const expected = await hmac(env.APP_SECRET, `done:${taskId}.${memberId}.${exp}`);
	return timingSafeEqualStr(expected, sig) ? { taskId: Number(taskId), memberId: Number(memberId) } : null;
}

export const normalizeDiscordHandle = (s: string) => s.trim().toLowerCase().replace(/^@/, '').replace(/\s*\(.*\)$/, '').replace(/#\d{1,4}$/, '');

export async function findMemberByDiscord(db: D1Database, identity: { id?: string | null; username?: string | null }): Promise<Member | null> {
	const discordId = (identity.id ?? '').trim(), username = normalizeDiscordHandle(identity.username ?? '');
	if (!discordId && !username) return null;
	const rows = await all<Member>(db, `SELECT * FROM members WHERE active = 1 AND discord <> ''`);
	if (discordId && /^\d{15,22}$/.test(discordId)) { const m = rows.find((x) => x.discord.trim() === discordId); if (m) return m; }
	return username ? rows.find((x) => normalizeDiscordHandle(x.discord) === username) ?? null : null;
}

export async function badgerDiscordMember(env: Env, request: Request): Promise<{ isBadger: false } | { isBadger: true; member: Member | null; discordId: string; username: string }> {
	const auth = request.headers.get('Authorization') ?? '';
	if (!env.BADGER_TOKEN || !timingSafeEqualStr(auth, `Bearer ${env.BADGER_TOKEN}`)) return { isBadger: false };
	const discordId = (request.headers.get('X-Badger-Discord-Id') ?? '').trim(), username = (request.headers.get('X-Badger-Discord-Username') ?? '').trim();
	if (!discordId && !username) return { isBadger: false };
	return { isBadger: true, member: await findMemberByDiscord(env.DB, { id: discordId, username }), discordId, username };
}
