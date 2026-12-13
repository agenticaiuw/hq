import { isExec } from '../perm.ts';
import type { Env, Viewer } from '../types.ts';
import { all, batchRun, first, getMeta, nowIso, run, setMeta } from './db.ts';

export const DEFAULT_GITHUB_REPOS = ['agenticaiuw/hive', 'agenticaiuw/hq'];
const CONFIG_KEY = 'integrations_config';
const STATUS_KEY = 'integrations_status';
const DISCORD_WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GITHUB_SYNC_INTERVAL_MS = 15 * 60_000;

export function isValidGithubRepo(raw: string): boolean {
	const s = raw.trim();
	return GITHUB_REPO_RE.test(s) && !s.includes('..');
}

export function isSafeBadgerUrl(raw: string): boolean {
	const s = raw.trim().replace(/\/+$/, '');
	if (!s) return false;
	try {
		const u = new URL(s);
		if (u.protocol !== 'https:' || u.username || u.password || u.port || (u.pathname !== '/' && u.pathname !== '')) return false;
		const h = u.hostname.toLowerCase();
		return h.endsWith('.workers.dev') || h === 'agenticaiuw.com' || h.endsWith('.agenticaiuw.com');
	} catch {
		return false;
	}
}

export async function ghFetch(url: string, token: string, accept = 'application/vnd.github+json'): Promise<Response> {
	const baseHeaders: Record<string, string> = { Accept: accept, 'User-Agent': 'agenticaiuw-hub' };
	let res = await fetch(url, {
		headers: token ? { ...baseHeaders, Authorization: `Bearer ${token}` } : baseHeaders,
		signal: AbortSignal.timeout(12_000)
	});
	// Fine-grained tokens scoped to one repo can return 403/404 on another public repo; retry unauthenticated.
	if (token && (res.status === 401 || res.status === 403 || res.status === 404)) {
		res = await fetch(url, { headers: baseHeaders, signal: AbortSignal.timeout(12_000) });
	}
	return res;
}

export type IntegrationsConfig = {
	badger_url: string;
	discord_exec_role: string;
	discord_lead_role: string;
	discord_member_role: string;
	team_roles: Record<string, string>;
	discord_announcements_webhook: string;
	team_webhooks: Record<string, string>;
	github_org: string;
	github_repos: string[];
};

export type IntegrationsStatus = {
	discord_synced_at?: string;
	discord_summary?: string;
	discord_archive_synced_at?: string;
	discord_archive_summary?: string;
	github_synced_at?: string;
	github_summary?: string;
	github_org_synced_at?: string;
	github_org_summary?: string;
};

export type AnnouncementRow = {
	id: number;
	title: string;
	body: string;
	team_id: number | null;
	team_name: string | null;
	team_kind: string | null;
	author_id: number | null;
	author_name: string | null;
	pinned: number;
	discord_posted_at: string;
	discord_target: string;
	created_at: string;
	updated_at: string;
	comment_count: number;
};

export type HubCommentEntity = 'decision' | 'kb' | 'announcement';
export type HubCommentRow = {
	id: number;
	entity_type: HubCommentEntity;
	entity_id: string;
	member_id: number | null;
	member_name: string | null;
	body: string;
	created_at: string;
};

export type GithubItemRow = {
	repo: string;
	number: number;
	kind: 'pr' | 'issue';
	title: string;
	state: string;
	draft: number;
	merged_at: string;
	author_login: string;
	member_id: number | null;
	member_name?: string | null;
	html_url: string;
	labels_json: string;
	body_snippet: string;
	updated_at: string;
	synced_at: string;
};

export function isDiscordWebhookUrl(raw: string): boolean {
	return DISCORD_WEBHOOK_RE.test(raw.trim());
}

export function maskWebhookUrl(raw: string): string {
	const u = raw.trim();
	if (!u) return '';
	const m = u.match(/\/webhooks\/(\d+)\/([A-Za-z0-9_-]+)$/);
	return m ? `…/webhooks/${m[1]}/${m[2].slice(0, 4)}••••` : 'Configured';
}

export function normalizeGithubRepos(raw: string | string[] | undefined | null): string[] {
	const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,]+/);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of list) {
		const clean = item.trim().replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\/+$/, '');
		if (!isValidGithubRepo(clean)) continue;
		const key = clean.toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			out.push(clean);
		}
	}
	return out;
}

export async function loadIntegrationsConfig(db: D1Database): Promise<IntegrationsConfig> {
	const raw = await getMeta(db, CONFIG_KEY).catch(() => null);
	let parsed: Partial<IntegrationsConfig> = {};
	try {
		if (raw) parsed = JSON.parse(raw) as Partial<IntegrationsConfig>;
	} catch {}
	const repos = normalizeGithubRepos(parsed.github_repos);
	return {
		badger_url: typeof parsed.badger_url === 'string' ? parsed.badger_url.trim().replace(/\/+$/, '') : '',
		discord_exec_role: typeof parsed.discord_exec_role === 'string' ? parsed.discord_exec_role.trim() : 'Exec',
		discord_lead_role: typeof parsed.discord_lead_role === 'string' ? parsed.discord_lead_role.trim() : 'Lead',
		discord_member_role: typeof parsed.discord_member_role === 'string' ? parsed.discord_member_role.trim() : '',
		team_roles: parsed.team_roles && typeof parsed.team_roles === 'object' ? parsed.team_roles : {},
		discord_announcements_webhook: typeof parsed.discord_announcements_webhook === 'string' ? parsed.discord_announcements_webhook.trim() : '',
		team_webhooks: parsed.team_webhooks && typeof parsed.team_webhooks === 'object' ? parsed.team_webhooks : {},
		github_org: typeof parsed.github_org === 'string' && /^[A-Za-z0-9-]+$/.test(parsed.github_org.trim()) ? parsed.github_org.trim() : 'agenticaiuw',
		github_repos: repos.length ? repos : [...DEFAULT_GITHUB_REPOS]
	};
}

export async function saveIntegrationsConfig(db: D1Database, next: IntegrationsConfig): Promise<IntegrationsConfig> {
	const clean: IntegrationsConfig = {
		badger_url: next.badger_url && isSafeBadgerUrl(next.badger_url) ? next.badger_url.trim().replace(/\/+$/, '') : '',
		discord_exec_role: next.discord_exec_role.trim().slice(0, 80),
		discord_lead_role: next.discord_lead_role.trim().slice(0, 80),
		discord_member_role: next.discord_member_role.trim().slice(0, 80),
		team_roles: Object.fromEntries(
			Object.entries(next.team_roles ?? {})
				.map(([k, v]) => [String(k), String(v ?? '').trim().slice(0, 80)])
				.filter(([k, v]) => /^\d+$/.test(k) && v)
		),
		discord_announcements_webhook: isDiscordWebhookUrl(next.discord_announcements_webhook) ? next.discord_announcements_webhook.trim() : '',
		team_webhooks: Object.fromEntries(
			Object.entries(next.team_webhooks ?? {})
				.map(([k, v]) => [String(k), String(v ?? '').trim()])
				.filter(([k, v]) => /^\d+$/.test(k) && isDiscordWebhookUrl(v))
		),
		github_org: /^[A-Za-z0-9-]+$/.test(String(next.github_org ?? '').trim()) ? String(next.github_org).trim() : 'agenticaiuw',
		github_repos: normalizeGithubRepos(next.github_repos)
	};
	if (!clean.github_repos.length) clean.github_repos = [...DEFAULT_GITHUB_REPOS];
	await setMeta(db, CONFIG_KEY, JSON.stringify(clean));
	return clean;
}

export async function loadIntegrationsStatus(db: D1Database): Promise<IntegrationsStatus> {
	const raw = await getMeta(db, STATUS_KEY).catch(() => null);
	try {
		return raw ? (JSON.parse(raw) as IntegrationsStatus) : {};
	} catch {
		return {};
	}
}

export async function patchIntegrationsStatus(db: D1Database, patch: Partial<IntegrationsStatus>) {
	const cur = await loadIntegrationsStatus(db);
	await setMeta(db, STATUS_KEY, JSON.stringify({ ...cur, ...patch })).catch(() => {});
}

export async function resolveBadgerUrl(env: Env, cfg?: IntegrationsConfig): Promise<string> {
	const envUrl = (env.BADGER_URL ?? '').trim().replace(/\/+$/, '');
	if (envUrl && isSafeBadgerUrl(envUrl)) return envUrl;
	const dbUrl = ((cfg ?? (await loadIntegrationsConfig(env.DB))).badger_url ?? '').trim().replace(/\/+$/, '');
	return dbUrl && isSafeBadgerUrl(dbUrl) ? dbUrl : '';
}

// ---------- 1. Hub -> Discord SSOT Role Sync (via Badger Bot) ----------

export type DiscordRoleSyncPlan = {
	managedRoles: string[];
	members: { memberId: number; name: string; discord: string; roles: string[] }[];
};

export async function buildDiscordRolePlan(db: D1Database, cfg: IntegrationsConfig, memberId?: number): Promise<DiscordRoleSyncPlan> {
	const [teams, people, memberships] = await Promise.all([
		all<{ id: number; name: string; kind: string }>(db, "SELECT id, name, kind FROM teams WHERE archived = 0 AND kind = 'project' ORDER BY name"),
		memberId
			? all<{ id: number; name: string; role: string; active: number; discord: string }>(db, "SELECT id, name, role, active, COALESCE(discord, '') AS discord FROM members WHERE id = ? AND trim(COALESCE(discord, '')) != ''", memberId)
			: all<{ id: number; name: string; role: string; active: number; discord: string }>(db, "SELECT id, name, role, active, COALESCE(discord, '') AS discord FROM members WHERE trim(COALESCE(discord, '')) != ''"),
		all<{ member_id: number; team_id: number; is_lead: number }>(
			db,
			`SELECT tm.member_id, tm.team_id, tm.is_lead FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE t.archived = 0 AND t.kind = 'project'${memberId ? ' AND tm.member_id = ?' : ''}`,
			...(memberId ? [memberId] : [])
		)
	]);

	const teamRoleById = new Map<number, string>();
	for (const t of teams) {
		const roleName = (cfg.team_roles[String(t.id)] || t.name).trim();
		if (roleName) teamRoleById.set(t.id, roleName);
	}

	const managedSet = new Map<string, string>();
	const addManaged = (name: string) => {
		const clean = name.trim();
		if (clean && !managedSet.has(clean.toLowerCase())) managedSet.set(clean.toLowerCase(), clean);
	};
	addManaged(cfg.discord_exec_role);
	addManaged(cfg.discord_lead_role);
	addManaged(cfg.discord_member_role);
	for (const r of teamRoleById.values()) addManaged(r);

	const byMember = new Map<number, { team_id: number; is_lead: number }[]>();
	for (const row of memberships) {
		(byMember.get(row.member_id) ?? byMember.set(row.member_id, []).get(row.member_id)!).push(row);
	}

	const members = people.map((p) => {
		const desired = new Map<string, string>();
		const want = (r: string) => {
			const clean = r.trim();
			if (clean) desired.set(clean.toLowerCase(), clean);
		};
		if (p.active) {
			if (cfg.discord_member_role) want(cfg.discord_member_role);
			if (p.role === 'exec' && cfg.discord_exec_role) want(cfg.discord_exec_role);
			const rows = byMember.get(p.id) ?? [];
			if (rows.some((r) => !!r.is_lead) && cfg.discord_lead_role) want(cfg.discord_lead_role);
			for (const r of rows) {
				const roleName = teamRoleById.get(r.team_id);
				if (roleName) want(roleName);
			}
		}
		return { memberId: p.id, name: p.name, discord: p.discord.trim(), roles: [...desired.values()] };
	});

	return { managedRoles: [...managedSet.values()], members };
}

export type DiscordRoleSyncResult = {
	ok: boolean;
	skipped?: boolean;
	reason?: string;
	matched?: number;
	unmatched?: string[];
	added?: number;
	removed?: number;
	unchanged?: number;
	missingRoles?: string[];
	errors?: string[];
};

export async function syncDiscordRoles(env: Env, opts: { memberId?: number; dryRun?: boolean } = {}): Promise<DiscordRoleSyncResult> {
	const cfg = await loadIntegrationsConfig(env.DB);
	const badgerUrl = await resolveBadgerUrl(env, cfg);
	if (!badgerUrl || !env.BADGER_TOKEN) {
		return { ok: false, skipped: true, reason: !badgerUrl ? 'Badger Bot URL is not configured yet.' : 'BADGER_TOKEN secret is not configured.' };
	}
	const plan = await buildDiscordRolePlan(env.DB, cfg, opts.memberId);
	if (!plan.members.length) {
		return { ok: true, matched: 0, unmatched: [], added: 0, removed: 0, unchanged: 0, missingRoles: [], errors: [] };
	}
	try {
		const res = await fetch(`${badgerUrl}/internal/sync-roles`, {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${env.BADGER_TOKEN}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				managedRoles: plan.managedRoles,
				members: plan.members.map(({ discord, roles }) => ({ discord, roles })),
				dryRun: !!opts.dryRun
			}),
			signal: AbortSignal.timeout(25_000)
		});
		const data = (await res.json().catch(() => null)) as DiscordRoleSyncResult | null;
		if (!res.ok || !data) {
			const reason = data?.reason || `Badger Bot returned HTTP ${res.status}`;
			if (!opts.dryRun) await patchIntegrationsStatus(env.DB, { discord_synced_at: nowIso(), discord_summary: `Failed: ${reason}` });
			return { ok: false, reason };
		}
		if (!opts.dryRun) {
			const summary = `${data.matched ?? 0} matched · +${data.added ?? 0} / -${data.removed ?? 0} role changes${data.unmatched?.length ? ` · ${data.unmatched.length} unmatched` : ''}`;
			await patchIntegrationsStatus(env.DB, { discord_synced_at: nowIso(), discord_summary: summary });
		}
		return data;
	} catch (e) {
		const reason = e instanceof Error ? e.message : String(e);
		if (!opts.dryRun) await patchIntegrationsStatus(env.DB, { discord_synced_at: nowIso(), discord_summary: `Error: ${reason.slice(0, 120)}` });
		return { ok: false, reason };
	}
}

export async function syncDiscordRolesQuietly(env: Env, memberId?: number): Promise<void> {
	await syncDiscordRoles(env, { memberId }).catch((e) => console.error('[discord-sync]', e));
}

// ---------- 2. Hub Announcements (D1 SSOT) + Discord Webhook Mirror ----------

export function canPostAnnouncement(v: Viewer, teamId: number | null): boolean {
	if (isExec(v)) return true;
	return !!teamId && v.leadOf.has(teamId);
}

const ANNOUNCEMENT_SELECT = `SELECT a.id, a.title, a.body, a.team_id, t.name AS team_name, t.kind AS team_kind,
	a.author_id, m.name AS author_name, a.pinned, a.discord_posted_at, a.discord_target, a.created_at, a.updated_at,
	(SELECT COUNT(*) FROM hub_comments c WHERE c.entity_type = 'announcement' AND c.entity_id = CAST(a.id AS TEXT) AND c.deleted_at = '') AS comment_count
	FROM announcements a
	LEFT JOIN teams t ON t.id = a.team_id
	LEFT JOIN members m ON m.id = a.author_id`;

export async function listAnnouncements(db: D1Database, v: Viewer, opts: { teamId?: number | null; limit?: number } = {}): Promise<AnnouncementRow[]> {
	const limit = Math.max(1, Math.min(100, opts.limit ?? 40));
	const clauses = [isExec(v) ? '1=1' : "(a.team_id IS NULL OR t.kind != 'exec')"];
	const params: (string | number)[] = [];
	if (opts.teamId) {
		clauses.push('a.team_id = ?');
		params.push(opts.teamId);
	}
	return all<AnnouncementRow>(
		db,
		`${ANNOUNCEMENT_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY a.pinned DESC, a.created_at DESC, a.id DESC LIMIT ?`,
		...params,
		limit
	);
}

export async function getAnnouncement(db: D1Database, v: Viewer, id: number): Promise<AnnouncementRow | null> {
	const row = await first<AnnouncementRow>(db, `${ANNOUNCEMENT_SELECT} WHERE a.id = ?`, id);
	if (!row) return null;
	if (!isExec(v) && row.team_kind === 'exec') return null;
	return row;
}

export function formatDiscordAnnouncement(a: { id: number; title: string; body: string; team_name?: string | null; author_name?: string | null }, appUrl: string): string {
	const link = `${appUrl.replace(/\/+$/, '')}/announcements/${a.id}`;
	const header = a.team_name ? `**${a.title}** · *${a.team_name}*` : `**${a.title}**`;
	const footer = `\n\n${a.author_name ? `— ${a.author_name} · ` : ''}[Read & comment in The Hub](<${link}>)`;
	const maxBody = Math.max(100, 1980 - header.length - footer.length - 2);
	const cleanBody = a.body.trim();
	const bodyPart = cleanBody.length > maxBody ? `${cleanBody.slice(0, maxBody - 1).trimEnd()}…` : cleanBody;
	return `${header}\n\n${bodyPart}${footer}`;
}

export async function mirrorAnnouncementToDiscord(env: Env, v: Viewer, id: number): Promise<{ ok: boolean; target?: string; error?: string }> {
	const row = await getAnnouncement(env.DB, v, id);
	if (!row) return { ok: false, error: 'Announcement not found.' };
	if (!isExec(v) && row.author_id !== v.id && !(row.team_id && v.leadOf.has(row.team_id))) {
		return { ok: false, error: 'You do not have permission to post this to Discord.' };
	}
	const cfg = await loadIntegrationsConfig(env.DB);
	const teamHook = row.team_id ? cfg.team_webhooks[String(row.team_id)] : '';
	const webhook = teamHook || cfg.discord_announcements_webhook;
	const target = teamHook && row.team_name ? `${row.team_name} Discord` : 'Club Discord';
	if (!webhook || !isDiscordWebhookUrl(webhook)) {
		return { ok: false, error: 'No Discord webhook URL is configured yet. Add one in Settings → Integrations.' };
	}
	const content = formatDiscordAnnouncement(row, env.APP_URL);
	try {
		const res = await fetch(webhook, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
			signal: AbortSignal.timeout(10_000)
		});
		if (!res.ok) return { ok: false, error: `Discord webhook returned HTTP ${res.status}.` };
		const at = nowIso();
		await run(env.DB, 'UPDATE announcements SET discord_posted_at = ?, discord_target = ? WHERE id = ?', at, target, row.id);
		return { ok: true, target };
	} catch (e) {
		return { ok: false, error: e instanceof Error ? e.message : 'Could not reach Discord webhook.' };
	}
}

export async function createAnnouncement(
	env: Env,
	v: Viewer,
	input: { title: string; body: string; teamId?: number | null; pinned?: boolean; postToDiscord?: boolean }
): Promise<{ id: number; discordOk?: boolean; discordError?: string }> {
	const title = input.title.trim().slice(0, 200);
	const body = input.body.trim().slice(0, 15_000);
	const teamId = input.teamId ?? null;
	if (!title || !body) throw new Error('Title and body are required.');
	if (!canPostAnnouncement(v, teamId)) throw new Error('You do not have permission to post here.');
	if (teamId) {
		const exists = await first<{ id: number }>(env.DB, 'SELECT id FROM teams WHERE id = ? AND archived = 0', teamId);
		if (!exists) throw new Error('Selected team was not found.');
	}
	const now = nowIso();
	const res = await run(
		env.DB,
		'INSERT INTO announcements (title, body, team_id, author_id, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
		title,
		body,
		teamId,
		v.id,
		input.pinned && isExec(v) ? 1 : 0,
		now,
		now
	);
	const id = Number(res.meta.last_row_id);
	if (input.postToDiscord) {
		const mirrored = await mirrorAnnouncementToDiscord(env, v, id);
		return { id, discordOk: mirrored.ok, ...(mirrored.error ? { discordError: mirrored.error } : {}) };
	}
	return { id };
}

export async function updateAnnouncement(
	db: D1Database,
	v: Viewer,
	id: number,
	input: { title?: string; body?: string; pinned?: boolean }
): Promise<void> {
	const row = await getAnnouncement(db, v, id);
	if (!row) throw new Error('Announcement not found.');
	if (!isExec(v) && row.author_id !== v.id) throw new Error('You do not have permission to edit this announcement.');
	const title = input.title !== undefined ? input.title.trim().slice(0, 200) : row.title;
	const body = input.body !== undefined ? input.body.trim().slice(0, 15_000) : row.body;
	if (!title || !body) throw new Error('Title and body are required.');
	const pinned = input.pinned !== undefined && isExec(v) ? (input.pinned ? 1 : 0) : row.pinned;
	await run(db, 'UPDATE announcements SET title = ?, body = ?, pinned = ?, updated_at = ? WHERE id = ?', title, body, pinned, nowIso(), id);
}

export async function deleteAnnouncement(db: D1Database, v: Viewer, id: number): Promise<void> {
	const row = await getAnnouncement(db, v, id);
	if (!row) throw new Error('Announcement not found.');
	if (!isExec(v) && row.author_id !== v.id) throw new Error('You do not have permission to delete this announcement.');
	await db.batch([
		db.prepare("DELETE FROM hub_comments WHERE entity_type = 'announcement' AND entity_id = ?").bind(String(id)),
		db.prepare('DELETE FROM announcements WHERE id = ?').bind(id)
	]);
}

// ---------- 3. Scoped Comments (Decisions, Docs, Announcements) ----------

export function listComments(db: D1Database, entityType: HubCommentEntity, entityId: string | number): Promise<HubCommentRow[]> {
	return all<HubCommentRow>(
		db,
		`SELECT c.id, c.entity_type, c.entity_id, c.member_id, m.name AS member_name, c.body, c.created_at
		 FROM hub_comments c LEFT JOIN members m ON m.id = c.member_id
		 WHERE c.entity_type = ? AND c.entity_id = ? AND c.deleted_at = ''
		 ORDER BY c.id ASC`,
		entityType,
		String(entityId)
	);
}

export async function addComment(db: D1Database, v: Viewer, entityType: HubCommentEntity, entityId: string | number, rawBody: string): Promise<number> {
	const body = rawBody.trim().slice(0, 5000);
	if (!body) throw new Error('Write a comment first.');
	const res = await run(
		db,
		'INSERT INTO hub_comments (entity_type, entity_id, member_id, body, created_at) VALUES (?, ?, ?, ?, ?)',
		entityType,
		String(entityId),
		v.id,
		body,
		nowIso()
	);
	return Number(res.meta.last_row_id);
}

export async function deleteComment(db: D1Database, v: Viewer, commentId: number): Promise<boolean> {
	const row = await first<{ id: number; member_id: number | null }>(db, "SELECT id, member_id FROM hub_comments WHERE id = ? AND deleted_at = ''", commentId);
	if (!row) return false;
	if (!isExec(v) && row.member_id !== v.id) throw new Error('You can only delete your own comments.');
	await run(db, 'UPDATE hub_comments SET deleted_at = ? WHERE id = ?', nowIso(), commentId);
	return true;
}

// ---------- 4. Lightweight GitHub <-> Hub Integration ----------

type RawGithubIssue = {
	number?: number;
	title?: string;
	state?: string;
	draft?: boolean;
	html_url?: string;
	body?: string | null;
	updated_at?: string;
	merged_at?: string | null;
	user?: { login?: string | null } | null;
	labels?: ({ name?: string } | string)[];
	pull_request?: { merged_at?: string | null; html_url?: string } | null;
};

export async function githubMemberMap(db: D1Database): Promise<Map<string, number>> {
	const rows = await all<{ id: number; github: string }>(db, "SELECT id, github FROM members WHERE trim(COALESCE(github, '')) != ''");
	const map = new Map<string, number>();
	for (const r of rows) map.set(r.github.trim().toLowerCase(), r.id);
	return map;
}

export function normalizeGithubRow(repo: string, raw: RawGithubIssue, isPr: boolean, memberMap: Map<string, number>, syncedAt: string): GithubItemRow | null {
	const num = Number(raw.number);
	if (!Number.isInteger(num) || num <= 0 || !raw.title || !raw.html_url) return null;
	const login = (raw.user?.login ?? '').trim();
	const mergedAt = String(raw.merged_at ?? raw.pull_request?.merged_at ?? '').trim();
	const labels = (raw.labels ?? [])
		.map((l) => (typeof l === 'string' ? l : (l?.name ?? '')).trim())
		.filter(Boolean)
		.slice(0, 10);
	return {
		repo,
		number: num,
		kind: isPr ? 'pr' : 'issue',
		title: String(raw.title).trim().slice(0, 300),
		state: mergedAt ? 'merged' : String(raw.state ?? 'open').toLowerCase(),
		draft: raw.draft ? 1 : 0,
		merged_at: mergedAt,
		author_login: login,
		member_id: login ? (memberMap.get(login.toLowerCase()) ?? null) : null,
		html_url: String(raw.html_url).trim().slice(0, 500),
		labels_json: JSON.stringify(labels),
		body_snippet: String(raw.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
		updated_at: String(raw.updated_at ?? syncedAt),
		synced_at: syncedAt
	};
}

export function upsertGithubStmt(db: D1Database, item: GithubItemRow) {
	return db
		.prepare(
			`INSERT INTO github_items (repo, number, kind, title, state, draft, merged_at, author_login, member_id, html_url, labels_json, body_snippet, updated_at, synced_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(repo, number) DO UPDATE SET
			   kind = excluded.kind, title = excluded.title, state = excluded.state, draft = excluded.draft,
			   merged_at = excluded.merged_at, author_login = excluded.author_login, member_id = excluded.member_id,
			   html_url = excluded.html_url, labels_json = excluded.labels_json, body_snippet = excluded.body_snippet,
			   updated_at = excluded.updated_at, synced_at = excluded.synced_at`
		)
		.bind(
			item.repo, item.number, item.kind, item.title, item.state, item.draft, item.merged_at,
			item.author_login, item.member_id, item.html_url, item.labels_json, item.body_snippet,
			item.updated_at, item.synced_at
		);
}

export async function syncGithubRepos(env: Env, opts: { force?: boolean } = {}): Promise<{ ok: boolean; synced: number; repos: string[]; errors: string[]; skipped?: boolean }> {
	const [cfg, status] = await Promise.all([loadIntegrationsConfig(env.DB), loadIntegrationsStatus(env.DB)]);
	if (!opts.force && status.github_synced_at) {
		const elapsed = Date.now() - Date.parse(status.github_synced_at);
		if (Number.isFinite(elapsed) && elapsed < GITHUB_SYNC_INTERVAL_MS) {
			return { ok: true, synced: 0, repos: cfg.github_repos, errors: [], skipped: true };
		}
	}
	const memberMap = await githubMemberMap(env.DB);
	const token = env.HIVE_DISPATCH_TOKEN || env.GITHUB_DISPATCH_TOKEN || '';
	const syncedAt = nowIso();
	const errors: string[] = [];
	const stmts: D1PreparedStatement[] = [];

	for (const repo of cfg.github_repos) {
		const url = `https://api.github.com/repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=50`;
		try {
			const res = await ghFetch(url, token);
			if (!res.ok) {
				errors.push(`${repo}: HTTP ${res.status}`);
				continue;
			}
			const list = (await res.json().catch(() => [])) as RawGithubIssue[];
			for (const raw of Array.isArray(list) ? list : []) {
				const item = normalizeGithubRow(repo, raw, !!raw.pull_request, memberMap, syncedAt);
				if (item) stmts.push(upsertGithubStmt(env.DB, item));
			}
		} catch (e) {
			errors.push(`${repo}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	await batchRun(env.DB, stmts);

	if (stmts.length) {
		// Batch in chunks of 40 so D1 stays comfortably under per-batch limits.
		for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
	}
	const summary = `${stmts.length} items across ${cfg.github_repos.length} ${cfg.github_repos.length === 1 ? 'repo' : 'repos'}${errors.length ? ` (${errors.length} error${errors.length === 1 ? '' : 's'})` : ''}`;
	await patchIntegrationsStatus(env.DB, { github_synced_at: syncedAt, github_summary: summary });
	return { ok: errors.length === 0 || stmts.length > 0, synced: stmts.length, repos: cfg.github_repos, errors };
}

export async function syncGithubQuietly(env: Env): Promise<void> {
	await syncGithubRepos(env, { force: false }).catch((e) => console.error('[github-sync]', e));
}

export async function verifyGithubSignature(secret: string, rawBody: string, header: string | null): Promise<boolean> {
	if (!secret || !header || !header.startsWith('sha256=')) return false;
	const expectedHex = header.slice(7).toLowerCase();
	if (!/^[0-9a-f]{64}$/.test(expectedHex)) return false;
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
	const actualHex = [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
	let diff = 0;
	for (let i = 0; i < 64; i++) diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
	return diff === 0;
}

export async function handleGithubWebhook(env: Env, request: Request): Promise<{ status: number; body: Record<string, unknown> }> {
	const rawBody = await request.text();
	const secret = env.GITHUB_WEBHOOK_SECRET ?? '';
	if (secret) {
		const ok = await verifyGithubSignature(secret, rawBody, request.headers.get('X-Hub-Signature-256'));
		if (!ok) return { status: 401, body: { error: 'Invalid signature' } };
	} else if (env.DEV_MODE !== '1') {
		return { status: 503, body: { error: 'GITHUB_WEBHOOK_SECRET is not configured' } };
	}
	const event = (request.headers.get('X-GitHub-Event') ?? '').toLowerCase();
	if (event === 'ping') return { status: 200, body: { ok: true, pong: true } };
	if (event === 'push') {
		try {
			const payload = JSON.parse(rawBody) as { repository?: { full_name?: string } };
			const repo = (payload.repository?.full_name ?? '').trim();
			if (isValidGithubRepo(repo)) {
				const { syncGithubOrg } = await import('./archive.ts');
				const res = await syncGithubOrg(env, { force: true, repoFilter: repo, maxFilesPerRun: 40 });
				return { status: 200, body: { ok: res.ok, repo, commits: res.commits, filesCached: res.filesCached } };
			}
		} catch {
			return { status: 400, body: { error: 'Invalid JSON' } };
		}
		return { status: 200, body: { ok: true, ignored: 'push' } };
	}
	if (event !== 'pull_request' && event !== 'issues') return { status: 200, body: { ok: true, ignored: event } };

	let payload: { repository?: { full_name?: string }; pull_request?: RawGithubIssue; issue?: RawGithubIssue };
	try {
		payload = JSON.parse(rawBody) as typeof payload;
	} catch {
		return { status: 400, body: { error: 'Invalid JSON' } };
	}
	const repo = (payload.repository?.full_name ?? '').trim();
	const rawItem = event === 'pull_request' ? payload.pull_request : payload.issue;
	if (!isValidGithubRepo(repo) || !rawItem) return { status: 400, body: { error: 'Missing repository or item' } };
	const memberMap = await githubMemberMap(env.DB);
	const row = normalizeGithubRow(repo, rawItem, event === 'pull_request', memberMap, nowIso());
	if (!row) return { status: 400, body: { error: 'Malformed GitHub item' } };
	await upsertGithubStmt(env.DB, row).run();
	return { status: 200, body: { ok: true, repo: row.repo, number: row.number, kind: row.kind, state: row.state } };
}

export async function listGithubItems(
	db: D1Database,
	opts: { repo?: string; kind?: 'pr' | 'issue'; state?: string; memberId?: number; q?: string; limit?: number; includePrivate?: boolean } = {}
): Promise<GithubItemRow[]> {
	const clauses = ['1=1'];
	const params: (string | number)[] = [];
	if (opts.includePrivate === false) clauses.push('COALESCE(r.private, 0) = 0');
	if (opts.repo) { clauses.push('g.repo = ? COLLATE NOCASE'); params.push(opts.repo); }
	if (opts.kind) { clauses.push('g.kind = ?'); params.push(opts.kind); }
	if (opts.state) { clauses.push('g.state = ?'); params.push(opts.state); }
	if (opts.memberId) { clauses.push('g.member_id = ?'); params.push(opts.memberId); }
	if (opts.q?.trim()) {
		const like = `%${opts.q.trim().toLowerCase()}%`;
		clauses.push('(lower(g.title) LIKE ? OR lower(g.repo) LIKE ? OR lower(g.author_login) LIKE ? OR CAST(g.number AS TEXT) = ?)');
		params.push(like, like, like, opts.q.trim().replace(/^#/, ''));
	}
	const limit = Math.max(1, Math.min(100, opts.limit ?? 30));
	return all<GithubItemRow>(
		db,
		`SELECT g.*, m.name AS member_name FROM github_items g LEFT JOIN members m ON m.id = g.member_id LEFT JOIN github_repos r ON r.full_name = g.repo
		 WHERE ${clauses.join(' AND ')} ORDER BY g.updated_at DESC LIMIT ?`,
		...params,
		limit
	).catch(() =>
		all<GithubItemRow>(
			db,
			`SELECT g.*, m.name AS member_name FROM github_items g LEFT JOIN members m ON m.id = g.member_id
			 WHERE ${clauses.filter((c) => !c.includes('r.private')).join(' AND ')} ORDER BY g.updated_at DESC LIMIT ?`,
			...params,
			limit
		)
	);
}

export async function memberGithubItems(db: D1Database, memberId: number, githubHandle?: string, limit = 12): Promise<GithubItemRow[]> {
	const clean = (githubHandle ?? '').trim().toLowerCase();
	if (clean) {
		return all<GithubItemRow>(
			db,
			'SELECT * FROM github_items WHERE member_id = ? OR lower(author_login) = ? ORDER BY updated_at DESC LIMIT ?',
			memberId,
			clean,
			limit
		).catch(() => []);
	}
	return all<GithubItemRow>(db, 'SELECT * FROM github_items WHERE member_id = ? ORDER BY updated_at DESC LIMIT ?', memberId, limit).catch(() => []);
}

export async function teamGithubItems(db: D1Database, teamId: number, limit = 8): Promise<GithubItemRow[]> {
	return all<GithubItemRow>(
		db,
		`SELECT * FROM (
			SELECT g.*, m.name AS member_name FROM github_items g
			JOIN team_members tm ON tm.member_id = g.member_id
			JOIN members m ON m.id = g.member_id
			WHERE tm.team_id = ?1 AND m.active = 1
			UNION
			SELECT g.*, m.name AS member_name FROM github_items g
			JOIN members m ON trim(COALESCE(m.github, '')) != '' AND lower(g.author_login) = lower(m.github)
			JOIN team_members tm ON tm.member_id = m.id
			WHERE tm.team_id = ?1 AND m.active = 1
		 ) ORDER BY updated_at DESC LIMIT ?2`,
		teamId,
		limit
	).catch(() => []);
}

export async function taskGithubItems(db: D1Database, opts: { taskId?: number | string; board?: boolean; text?: string }): Promise<GithubItemRow[]> {
	const text = opts.text ?? '';
	const urls = [...text.matchAll(/https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:pull|issues)\/(\d+)/gi)];
	const clauses: string[] = [];
	const params: (string | number)[] = [];
	for (const m of urls.slice(0, 6)) {
		clauses.push('(lower(repo) = lower(?) AND number = ?)');
		params.push(m[1], Number(m[2]));
	}
	if (opts.taskId) {
		const pathToken = opts.board ? `/board-tasks/${opts.taskId}` : `/tasks/${opts.taskId}`;
		clauses.push('body_snippet LIKE ?');
		params.push(`%${pathToken}%`);
	}
	if (!clauses.length) return [];
	return all<GithubItemRow>(
		db,
		`SELECT g.*, m.name AS member_name FROM github_items g LEFT JOIN members m ON m.id = g.member_id
		 WHERE ${clauses.join(' OR ')} ORDER BY g.updated_at DESC LIMIT 8`,
		...params
	).catch(() => []);
}
