import { isExec } from '../perm.ts';
import type { Env, Viewer } from '../types.ts';
import { all, batchRun, first, nowIso, run } from './db.ts';
import { ghFetch, githubMemberMap, isValidGithubRepo, loadIntegrationsConfig, loadIntegrationsStatus, normalizeGithubRow, patchIntegrationsStatus, resolveBadgerUrl, upsertGithubStmt } from './integrations.ts';

const GITHUB_ORG_INTERVAL_MS = 4 * 60_000;
const MAX_CODE_BYTES = 256_000;
const TEXT_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|svelte|py|rs|go|md|txt|sql|json|jsonc|toml|ya?ml|css|scss|html|sh|bash|zsh|swift|kt|java|c|cc|cpp|h|hpp|rb|php|svg|env\.example|gitignore|dockerfile)$/i;
const SKIP_PATH_RE = /(^|\/)(node_modules|dist|build|\.svelte-kit|\.git|vendor|target|__pycache__|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|bun\.lockb|\.DS_Store)(\/|$)|\.min\.(js|css)$/i;
const SPECIAL_TEXT_NAMES = new Set(['readme', 'license', 'makefile', 'dockerfile', 'procfile', 'agents.md', 'specs.md']);

export type DiscordChannelRow = {
	id: string;
	name: string;
	type: number;
	parent_id: string;
	category_name: string;
	topic: string;
	position: number;
	is_private: number;
	synced_at: string;
	message_count?: number;
	last_at?: string | null;
};

export type DiscordMessageRow = {
	id: string;
	channel_id: string;
	channel_name?: string;
	is_private?: number;
	author_id: string;
	author_name: string;
	author_username: string;
	author_bot: number;
	member_id: number | null;
	member_name?: string | null;
	content: string;
	attachments_json: string;
	embeds_json: string;
	reply_to_id: string;
	created_at: string;
	edited_at: string;
	deleted_at: string;
};

export type GithubRepoRow = {
	full_name: string;
	name: string;
	description: string;
	default_branch: string;
	language: string;
	html_url: string;
	private: number;
	archived: number;
	stargazers_count: number;
	open_issues_count: number;
	head_sha: string;
	readme: string;
	pushed_at: string;
	synced_at: string;
	file_count?: number;
	commit_count?: number;
	item_count?: number;
};

export type GithubCommitRow = {
	repo: string;
	sha: string;
	message: string;
	author_name: string;
	author_login: string;
	member_id: number | null;
	member_name?: string | null;
	html_url: string;
	committed_at: string;
};

export type GithubFileRow = {
	repo: string;
	path: string;
	sha: string;
	size: number;
	r2_key: string;
	snippet: string;
	synced_at: string;
};

// ---------- Discord Server Archive Ingestion & Queries ----------

export type DiscordSyncPayload = {
	channels?: Array<{
		id: string;
		name: string;
		type?: number;
		parent_id?: string;
		category_name?: string;
		topic?: string;
		position?: number;
		is_private?: boolean;
	}>;
	messages?: Array<{
		id: string;
		channel_id: string;
		author_id: string;
		author_name: string;
		author_username?: string;
		author_bot?: boolean;
		content?: string;
		attachments?: unknown[];
		embeds?: unknown[];
		reply_to_id?: string;
		created_at?: string;
		edited_at?: string;
	}>;
	deletes?: string[];
	archiveStatus?: string;
};

export async function ingestDiscordSync(db: D1Database, payload: DiscordSyncPayload): Promise<{ channels: number; messages: number; deletes: number }> {
	const now = nowIso();
	const stmts: D1PreparedStatement[] = [];
	let channelsCount = 0;
	let messagesCount = 0;
	let deletesCount = 0;

	for (const ch of payload.channels ?? []) {
		if (!ch?.id || !ch?.name) continue;
		channelsCount++;
		stmts.push(
			db
				.prepare(
					`INSERT INTO discord_channels (id, name, type, parent_id, category_name, topic, position, is_private, synced_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT(id) DO UPDATE SET
					   name = excluded.name, type = excluded.type, parent_id = excluded.parent_id,
					   category_name = excluded.category_name, topic = excluded.topic, position = excluded.position,
					   is_private = excluded.is_private, synced_at = excluded.synced_at`
				)
				.bind(
					String(ch.id).slice(0, 40),
					String(ch.name).slice(0, 120),
					Number(ch.type ?? 0),
					String(ch.parent_id ?? '').slice(0, 40),
					String(ch.category_name ?? '').slice(0, 120),
					String(ch.topic ?? '').slice(0, 500),
					Number(ch.position ?? 0),
					ch.is_private ? 1 : 0,
					now
				)
		);
	}

	if (payload.messages?.length) {
		const members = await all<{ id: number; discord: string }>(db, "SELECT id, discord FROM members WHERE trim(COALESCE(discord, '')) != ''").catch(() => []);
		const byDiscord = new Map<string, number>();
		for (const m of members) {
			const clean = m.discord.trim().replace(/^@/, '').toLowerCase();
			if (clean) byDiscord.set(clean, m.id);
		}
		for (const msg of payload.messages) {
			if (!msg?.id || !msg?.channel_id) continue;
			messagesCount++;
			const username = String(msg.author_username ?? '').trim();
			const authorName = String(msg.author_name ?? username ?? 'Unknown').trim();
			const memberId =
				byDiscord.get(String(msg.author_id ?? '').trim().toLowerCase()) ??
				byDiscord.get(username.toLowerCase()) ??
				byDiscord.get(authorName.toLowerCase()) ??
				null;
			stmts.push(
				db
					.prepare(
						`INSERT INTO discord_messages (id, channel_id, author_id, author_name, author_username, author_bot, member_id, content, attachments_json, embeds_json, reply_to_id, created_at, edited_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						 ON CONFLICT(id) DO UPDATE SET
						   author_name = excluded.author_name,
						   author_username = excluded.author_username,
						   member_id = COALESCE(excluded.member_id, discord_messages.member_id),
						   content = excluded.content,
						   attachments_json = excluded.attachments_json,
						   embeds_json = excluded.embeds_json,
						   edited_at = CASE WHEN excluded.edited_at != '' THEN excluded.edited_at ELSE discord_messages.edited_at END`
					)
					.bind(
						String(msg.id).slice(0, 40),
						String(msg.channel_id).slice(0, 40),
						String(msg.author_id ?? '').slice(0, 40),
						authorName.slice(0, 120),
						username.slice(0, 100),
						msg.author_bot ? 1 : 0,
						memberId,
						String(msg.content ?? '').slice(0, 8000),
						JSON.stringify(Array.isArray(msg.attachments) ? msg.attachments.slice(0, 10) : []),
						JSON.stringify(Array.isArray(msg.embeds) ? msg.embeds.slice(0, 6) : []),
						String(msg.reply_to_id ?? '').slice(0, 40),
						String(msg.created_at || now),
						String(msg.edited_at ?? '')
					)
			);
		}
	}

	for (const delId of payload.deletes ?? []) {
		if (!delId) continue;
		deletesCount++;
		stmts.push(db.prepare("UPDATE discord_messages SET deleted_at = ? WHERE id = ? AND deleted_at = ''").bind(now, String(delId)));
	}

	await batchRun(db, stmts);

	if (payload.archiveStatus || channelsCount > 0 || messagesCount > 0) {
		const counts = await first<{ ch: number; msg: number }>(
			db,
			"SELECT (SELECT COUNT(*) FROM discord_channels) AS ch, (SELECT COUNT(*) FROM discord_messages WHERE deleted_at = '') AS msg"
		).catch(() => null);
		const summary = payload.archiveStatus || (counts ? `${counts.msg} messages across ${counts.ch} channels` : `${messagesCount} messages synced`);
		await patchIntegrationsStatus(db, { discord_archive_synced_at: now, discord_archive_summary: summary });
	}

	return { channels: channelsCount, messages: messagesCount, deletes: deletesCount };
}

export async function triggerDiscordArchiveBackfill(
	env: Env,
	opts: { force?: boolean; statusOnly?: boolean } = {}
): Promise<{ ok: boolean; reason?: string; channels?: number; queued?: number; pushed?: number; channelsTotal?: number; channelsDone?: number; messagesPushed?: number }> {
	const cfg = await loadIntegrationsConfig(env.DB);
	const badgerUrl = await resolveBadgerUrl(env, cfg);
	if (!badgerUrl || !env.BADGER_TOKEN) {
		return { ok: false, reason: !badgerUrl ? 'Badger Bot URL is not configured yet.' : 'BADGER_TOKEN secret is not configured.' };
	}
	try {
		const res = await fetch(`${badgerUrl}/internal/sync-discord-archive`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${env.BADGER_TOKEN}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ force: !!opts.force, statusOnly: !!opts.statusOnly }),
			signal: AbortSignal.timeout(25_000)
		});
		const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
		if (!res.ok || !data) return { ok: false, reason: String(data?.reason ?? `Badger Bot returned HTTP ${res.status}`) };
		return { ok: true, ...data };
	} catch (e) {
		return { ok: false, reason: e instanceof Error ? e.message : String(e) };
	}
}

export async function listDiscordChannels(db: D1Database, v: Viewer): Promise<DiscordChannelRow[]> {
	return all<DiscordChannelRow>(
		db,
		`SELECT c.*, COALESCE(s.message_count, 0) AS message_count, s.last_at
		 FROM discord_channels c
		 LEFT JOIN (
		   SELECT channel_id, COUNT(*) AS message_count, MAX(created_at) AS last_at
		   FROM discord_messages WHERE deleted_at = '' GROUP BY channel_id
		 ) s ON s.channel_id = c.id
		 ${isExec(v) ? '' : 'WHERE c.is_private = 0'}
		 ORDER BY COALESCE(NULLIF(c.category_name, ''), 'zzz') COLLATE NOCASE, c.position ASC, c.name COLLATE NOCASE`
	).catch(() => []);
}

export async function listDiscordMessages(
	db: D1Database,
	v: Viewer,
	opts: { channelId?: string; q?: string; memberId?: number; beforeId?: string; limit?: number } = {}
): Promise<DiscordMessageRow[]> {
	const clauses = ["m.deleted_at = ''"];
	const params: (string | number)[] = [];
	if (!isExec(v)) clauses.push('c.is_private = 0');
	if (opts.channelId) { clauses.push('m.channel_id = ?'); params.push(opts.channelId); }
	if (opts.memberId) { clauses.push('m.member_id = ?'); params.push(opts.memberId); }
	if (opts.beforeId) { clauses.push('m.id < ?'); params.push(opts.beforeId); }
	if (opts.q?.trim()) {
		const toks = opts.q.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
		for (const t of toks) {
			clauses.push('(lower(m.content) LIKE ? OR lower(m.author_name) LIKE ? OR lower(m.author_username) LIKE ? OR lower(COALESCE(c.name, \'\')) LIKE ?)');
			params.push(`%${t}%`, `%${t}%`, `%${t}%`, `%${t}%`);
		}
	}
	const limit = Math.max(1, Math.min(100, opts.limit ?? 50));
	return all<DiscordMessageRow>(
		db,
		`SELECT m.*, COALESCE(c.name, m.channel_id) AS channel_name, COALESCE(c.is_private, 0) AS is_private, mb.name AS member_name
		 FROM discord_messages m
		 LEFT JOIN discord_channels c ON c.id = m.channel_id
		 LEFT JOIN members mb ON mb.id = m.member_id
		 WHERE ${clauses.join(' AND ')}
		 ORDER BY m.created_at DESC, m.id DESC
		 LIMIT ?`,
		...params,
		limit
	).catch(() => []);
}

// ---------- Full GitHub Org + Code Mirror ----------

export function isMirrorableTextFile(path: string, size: number): boolean {
	if (size <= 0 || size > MAX_CODE_BYTES) return false;
	if (SKIP_PATH_RE.test(path)) return false;
	const base = path.split('/').pop()?.toLowerCase() ?? '';
	return TEXT_EXT_RE.test(path) || SPECIAL_TEXT_NAMES.has(base);
}

type RawRepo = {
	full_name?: string;
	name?: string;
	description?: string | null;
	default_branch?: string;
	language?: string | null;
	html_url?: string;
	private?: boolean;
	archived?: boolean;
	stargazers_count?: number;
	open_issues_count?: number;
	pushed_at?: string | null;
};

type RawCommit = {
	sha?: string;
	html_url?: string;
	commit?: { message?: string; author?: { name?: string; date?: string } };
	author?: { login?: string | null } | null;
};

type RawTreeEntry = { path?: string; type?: string; sha?: string; size?: number };

export async function syncGithubOrg(
	env: Env,
	opts: { force?: boolean; org?: string; repoFilter?: string; priorityRepo?: string; maxFilesPerRun?: number } = {}
): Promise<{ ok: boolean; org: string; repos: number; commits: number; filesIndexed: number; filesCached: number; errors: string[]; skipped?: boolean }> {
	const [cfg, status] = await Promise.all([loadIntegrationsConfig(env.DB), loadIntegrationsStatus(env.DB)]);
	const org = (opts.org || cfg.github_org || 'agenticaiuw').trim();
	if (!opts.force && status.github_org_synced_at) {
		const elapsed = Date.now() - Date.parse(status.github_org_synced_at);
		if (Number.isFinite(elapsed) && elapsed < GITHUB_ORG_INTERVAL_MS) {
			return { ok: true, org, repos: 0, commits: 0, filesIndexed: 0, filesCached: 0, errors: [], skipped: true };
		}
	}

	const token = env.HIVE_DISPATCH_TOKEN || env.GITHUB_DISPATCH_TOKEN || '';
	const syncedAt = nowIso();
	const errors: string[] = [];
	const memberByGithub = await githubMemberMap(env.DB).catch(() => new Map<string, number>());

	let rawRepos: RawRepo[] = [];
	if (opts.repoFilter) {
		if (!isValidGithubRepo(opts.repoFilter)) return { ok: false, org, repos: 0, commits: 0, filesIndexed: 0, filesCached: 0, errors: ['Invalid repoFilter'] };
		const res = await ghFetch(`https://api.github.com/repos/${opts.repoFilter.trim()}`, token).catch(() => null);
		if (res?.ok) rawRepos = [(await res.json()) as RawRepo];
		else errors.push(`${opts.repoFilter}: HTTP ${res?.status ?? 'err'}`);
	} else {
		const res = await ghFetch(`https://api.github.com/orgs/${encodeURIComponent(org)}/repos?per_page=100&type=all&sort=pushed`, token).catch(() => null);
		if (res?.ok) rawRepos = ((await res.json().catch(() => [])) as RawRepo[]) ?? [];
		else errors.push(`org ${org}: HTTP ${res?.status ?? 'err'}`);
	}

	const existingRepos = new Map(
		(await all<{ full_name: string; head_sha: string; pushed_at: string }>(env.DB, 'SELECT full_name, head_sha, pushed_at FROM github_repos').catch(() => [])).map((r) => [r.full_name.toLowerCase(), r])
	);
	const uncachedByRepo = new Map<string, number>();
	const uncachedRows = await all<{ repo: string; path: string; size: number }>(
		env.DB,
		"SELECT repo, path, size FROM github_files WHERE r2_key = ''"
	).catch(() => []);
	for (const row of uncachedRows) {
		if (isMirrorableTextFile(row.path, row.size)) {
			const k = row.repo.toLowerCase();
			uncachedByRepo.set(k, (uncachedByRepo.get(k) ?? 0) + 1);
		}
	}

	if (opts.priorityRepo) {
		const target = opts.priorityRepo.trim().toLowerCase();
		rawRepos.sort((a, b) => {
			const am = (a.full_name ?? '').toLowerCase() === target ? 0 : 1;
			const bm = (b.full_name ?? '').toLowerCase() === target ? 0 : 1;
			return am - bm;
		});
	}

	let commitsTotal = 0;
	let filesIndexed = 0;
	let filesCached = 0;
	const maxFiles = Math.max(10, Math.min(200, opts.maxFilesPerRun ?? 90));

	for (const r of rawRepos) {
		const fullName = (r.full_name ?? '').trim();
		const branch = (r.default_branch ?? 'main').trim() || 'main';
		if (!fullName || !r.html_url) continue;
		const prevRepo = existingRepos.get(fullName.toLowerCase());
		const prevSha = prevRepo?.head_sha ?? '';
		const pushedAt = String(r.pushed_at ?? '');
		const hasUncachedText = (uncachedByRepo.get(fullName.toLowerCase()) ?? 0) > 0;
		if (!opts.force && prevRepo && prevSha && pushedAt && prevRepo.pushed_at === pushedAt && !hasUncachedText) continue;

		// 1. Fetch recent commits
		let headSha = prevSha;
		const commitStmts: D1PreparedStatement[] = [];
		const commitsRes = await ghFetch(`https://api.github.com/repos/${fullName}/commits?per_page=25`, token).catch(() => null);
		if (commitsRes?.ok) {
			const commits = (await commitsRes.json().catch(() => [])) as RawCommit[];
			if (Array.isArray(commits) && commits.length) {
				headSha = String(commits[0].sha ?? headSha);
				for (const c of commits) {
					const sha = String(c.sha ?? '').trim();
					if (!sha) continue;
					const login = String(c.author?.login ?? '').trim();
					const msg = String(c.commit?.message ?? '').trim().slice(0, 600);
					commitStmts.push(
						env.DB
							.prepare(
								`INSERT INTO github_commits (repo, sha, message, author_name, author_login, member_id, html_url, committed_at)
								 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
								 ON CONFLICT(repo, sha) DO UPDATE SET
								   message = excluded.message, author_login = excluded.author_login, member_id = excluded.member_id`
							)
							.bind(
								fullName,
								sha,
								msg,
								String(c.commit?.author?.name ?? login ?? '').slice(0, 120),
								login.slice(0, 100),
								login ? (memberByGithub.get(login.toLowerCase()) ?? null) : null,
								String(c.html_url ?? `${r.html_url}/commit/${sha}`),
								String(c.commit?.author?.date ?? syncedAt)
							)
					);
					commitsTotal++;
				}
			}
		}

		// 2. Fetch README if head changed or missing
		const existingReadme = prevSha && prevSha === headSha
			? (await first<{ readme: string }>(env.DB, 'SELECT readme FROM github_repos WHERE full_name = ?', fullName).catch(() => null))?.readme ?? ''
			: '';
		let readme = existingReadme;
		if (!existingReadme || prevSha !== headSha) {
			const readmeRes = await ghFetch(`https://api.github.com/repos/${fullName}/readme`, token, 'application/vnd.github.raw+json').catch(() => null);
			if (readmeRes?.ok) readme = (await readmeRes.text()).slice(0, 40_000);
		}

		await run(
			env.DB,
			`INSERT INTO github_repos (full_name, name, description, default_branch, language, html_url, private, archived, stargazers_count, open_issues_count, head_sha, readme, pushed_at, synced_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(full_name) DO UPDATE SET
			   description = excluded.description, default_branch = excluded.default_branch, language = excluded.language,
			   html_url = excluded.html_url, private = excluded.private, archived = excluded.archived,
			   stargazers_count = excluded.stargazers_count, open_issues_count = excluded.open_issues_count,
			   head_sha = excluded.head_sha, readme = excluded.readme, pushed_at = excluded.pushed_at, synced_at = excluded.synced_at`,
			fullName,
			String(r.name ?? fullName.split('/').pop() ?? fullName),
			String(r.description ?? '').slice(0, 500),
			branch,
			String(r.language ?? '').slice(0, 60),
			String(r.html_url),
			r.private ? 1 : 0,
			r.archived ? 1 : 0,
			Number(r.stargazers_count ?? 0),
			Number(r.open_issues_count ?? 0),
			headSha,
			readme,
			pushedAt,
			syncedAt
		);
		await batchRun(env.DB, commitStmts);

		// 3. Sync PRs & issues for every org repo into github_items too
		const issuesRes = await ghFetch(`https://api.github.com/repos/${fullName}/issues?state=all&sort=updated&direction=desc&per_page=30`, token).catch(() => null);
		if (issuesRes?.ok) {
			const issues = (await issuesRes.json().catch(() => [])) as Array<Parameters<typeof normalizeGithubRow>[1]>;
			const itemStmts: D1PreparedStatement[] = [];
			for (const raw of Array.isArray(issues) ? issues : []) {
				const item = normalizeGithubRow(fullName, raw, !!raw.pull_request, memberByGithub, syncedAt);
				if (item) itemStmts.push(upsertGithubStmt(env.DB, item));
			}
			await batchRun(env.DB, itemStmts);
		}

		// 4. Sync recursive git file tree & cache text source files in R2 (only changed SHAs, in parallel chunks!)
		const existingFiles = await all<{ path: string; sha: string; size: number; r2_key: string; snippet: string }>(
			env.DB,
			'SELECT path, sha, size, r2_key, snippet FROM github_files WHERE repo = ?',
			fullName
		).catch(() => []);
		const existingFileMap = new Map(existingFiles.map((f) => [f.path, f]));
		const needsTree = prevSha !== headSha || existingFiles.length === 0 || existingFiles.some((f) => !f.r2_key && isMirrorableTextFile(f.path, f.size));
		if (!needsTree) continue;

		const treeRes = await ghFetch(`https://api.github.com/repos/${fullName}/git/trees/${encodeURIComponent(branch)}?recursive=1`, token).catch(() => null);
		if (!treeRes?.ok) {
			errors.push(`${fullName} tree: HTTP ${treeRes?.status ?? 'err'}`);
			continue;
		}
		const treeData = (await treeRes.json().catch(() => null)) as { tree?: RawTreeEntry[] } | null;
		const blobs = (treeData?.tree ?? []).filter((e) => e.type === 'blob' && e.path && !SKIP_PATH_RE.test(e.path)).slice(0, 1500);
		const livePaths = new Set(blobs.map((b) => b.path!));

		const fileStmts: D1PreparedStatement[] = [];
		for (const old of existingFiles) {
			if (!livePaths.has(old.path)) {
				fileStmts.push(env.DB.prepare('DELETE FROM github_files WHERE repo = ? AND path = ?').bind(fullName, old.path));
			}
		}

		const pendingFetch: Array<{ path: string; sha: string; size: number }> = [];
		const resolved = new Map<string, { r2Key: string; snippet: string }>();
		for (const b of blobs) {
			const p = b.path!, sha = String(b.sha ?? ''), size = Number(b.size ?? 0), prev = existingFileMap.get(p);
			const r2Key = prev && prev.sha === sha ? prev.r2_key : '';
			const snippet = prev && prev.sha === sha ? prev.snippet : '';
			resolved.set(p, { r2Key, snippet });
			if (!r2Key && isMirrorableTextFile(p, size) && filesCached + pendingFetch.length < maxFiles && env.FILES) {
				pendingFetch.push({ path: p, sha, size });
			}
		}
		for (let i = 0; i < pendingFetch.length; i += 8) {
			await Promise.all(
				pendingFetch.slice(i, i + 8).map(async ({ path: p }) => {
					const encodedPath = p.split('/').map(encodeURIComponent).join('/');
					const rawUrl = `https://raw.githubusercontent.com/${fullName}/${encodeURIComponent(branch)}/${encodedPath}`;
					const rawRes = await fetch(rawUrl, {
						headers: r.private && token ? { Authorization: `Bearer ${token}`, 'User-Agent': 'agenticaiuw-hub' } : { 'User-Agent': 'agenticaiuw-hub' },
						signal: AbortSignal.timeout(8_000)
					}).catch(() => null);
					if (!rawRes?.ok) return;
					const text = await rawRes.text();
					const key = `github-mirror/${fullName}/${p}`;
					await env.FILES!.put(key, text, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
					resolved.set(p, { r2Key: key, snippet: text.replace(/\s+/g, ' ').trim().slice(0, 420) });
					filesCached++;
				})
			);
		}
		for (const b of blobs) {
			const p = b.path!, sha = String(b.sha ?? ''), size = Number(b.size ?? 0), cur = resolved.get(p)!;
			fileStmts.push(
				env.DB
					.prepare(
						`INSERT INTO github_files (repo, path, sha, size, r2_key, snippet, synced_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?)
						 ON CONFLICT(repo, path) DO UPDATE SET
						   sha = excluded.sha, size = excluded.size, r2_key = excluded.r2_key, snippet = excluded.snippet, synced_at = excluded.synced_at`
					)
					.bind(fullName, p, sha, size, cur.r2Key, cur.snippet, syncedAt)
			);
			filesIndexed++;
		}
		await batchRun(env.DB, fileStmts);
	}

	const totals = await first<{ repos: number; files: number; commits: number }>(
		env.DB,
		'SELECT (SELECT COUNT(*) FROM github_repos) AS repos, (SELECT COUNT(*) FROM github_files) AS files, (SELECT COUNT(*) FROM github_commits) AS commits'
	).catch(() => null);
	const repoTotal = totals?.repos ?? rawRepos.length;
	const fileTotal = totals?.files ?? filesIndexed;
	const commitTotal = totals?.commits ?? commitsTotal;
	const summary = `${repoTotal} repos, ${fileTotal} files mirrored, ${commitTotal} commits`;
	await patchIntegrationsStatus(env.DB, { github_org_synced_at: syncedAt, github_org_summary: summary });
	return { ok: errors.length === 0 || rawRepos.length > 0, org, repos: rawRepos.length, commits: commitsTotal, filesIndexed, filesCached, errors };
}

export async function syncGithubOrgQuietly(env: Env): Promise<void> {
	await syncGithubOrg(env, { force: false, maxFilesPerRun: 60 }).catch((e) => console.error('[github-org-sync]', e));
}

export function listGithubRepos(db: D1Database, opts: { includePrivate?: boolean; includeReadme?: boolean } = {}): Promise<GithubRepoRow[]> {
	const cols = opts.includeReadme === false
		? `r.full_name, r.name, r.description, r.default_branch, r.language, r.html_url, r.private, r.archived, r.stargazers_count, r.open_issues_count, r.head_sha, '' AS readme, r.pushed_at, r.synced_at`
		: 'r.*';
	const where = opts.includePrivate === false ? 'WHERE r.private = 0' : '';
	return all<GithubRepoRow>(
		db,
		`SELECT ${cols},
		   (SELECT COUNT(*) FROM github_files f WHERE f.repo = r.full_name) AS file_count,
		   (SELECT COUNT(*) FROM github_commits c WHERE c.repo = r.full_name) AS commit_count,
		   (SELECT COUNT(*) FROM github_items i WHERE i.repo = r.full_name) AS item_count
		 FROM github_repos r
		 ${where}
		 ORDER BY r.archived ASC, r.pushed_at DESC, r.name COLLATE NOCASE`
	).catch(() =>
		all<GithubRepoRow>(
			db,
			`SELECT ${cols},
			   (SELECT COUNT(*) FROM github_files f WHERE f.repo = r.full_name) AS file_count,
			   (SELECT COUNT(*) FROM github_commits c WHERE c.repo = r.full_name) AS commit_count,
			   0 AS item_count
			 FROM github_repos r
			 ${where}
			 ORDER BY r.archived ASC, r.pushed_at DESC, r.name COLLATE NOCASE`
		).catch(() => [])
	);
}

export const readGithubReadme = (db: D1Database, repo: string) =>
	first<{ readme: string }>(db, 'SELECT readme FROM github_repos WHERE full_name = ? COLLATE NOCASE', repo).then((r) => r?.readme ?? '').catch(() => '');

export function listGithubCommits(db: D1Database, opts: { repo?: string; memberId?: number; limit?: number; includePrivate?: boolean } = {}): Promise<GithubCommitRow[]> {
	const clauses = ['1=1'];
	const params: (string | number)[] = [];
	if (opts.includePrivate === false) clauses.push('COALESCE(r.private, 0) = 0');
	if (opts.repo) { clauses.push('c.repo = ? COLLATE NOCASE'); params.push(opts.repo); }
	if (opts.memberId) { clauses.push('c.member_id = ?'); params.push(opts.memberId); }
	const limit = Math.max(1, Math.min(100, opts.limit ?? 30));
	return all<GithubCommitRow>(
		db,
		`SELECT c.*, m.name AS member_name FROM github_commits c LEFT JOIN members m ON m.id = c.member_id LEFT JOIN github_repos r ON r.full_name = c.repo
		 WHERE ${clauses.join(' AND ')} ORDER BY c.committed_at DESC LIMIT ?`,
		...params,
		limit
	).catch(() => []);
}

export function listGithubFiles(
	db: D1Database,
	repo: string,
	q?: string,
	limit = 500,
	includePrivate = true,
	includeSnippet = true
): Promise<GithubFileRow[]> {
	const clauses = ['f.repo = ? COLLATE NOCASE'];
	const params: (string | number)[] = [repo];
	if (!includePrivate) clauses.push('COALESCE(r.private, 0) = 0');
	if (q?.trim()) {
		const like = `%${q.trim().toLowerCase()}%`;
		clauses.push('(lower(f.path) LIKE ? OR lower(f.snippet) LIKE ?)');
		params.push(like, like);
	}
	const cols = includeSnippet ? 'f.*' : "f.repo, f.path, f.sha, f.size, f.r2_key, '' AS snippet, f.synced_at";
	return all<GithubFileRow>(
		db,
		`SELECT ${cols} FROM github_files f LEFT JOIN github_repos r ON r.full_name = f.repo WHERE ${clauses.join(' AND ')} ORDER BY f.path COLLATE NOCASE LIMIT ?`,
		...params,
		Math.max(1, Math.min(2500, limit))
	).catch(() => []);
}

export async function readGithubFile(env: Env, repo: string, path: string, includePrivate = true): Promise<{ file: GithubFileRow; content: string; truncated?: boolean; binary?: boolean } | null> {
	const row = await first<GithubFileRow & { is_private?: number }>(
		env.DB,
		`SELECT f.*, COALESCE(r.private, 0) AS is_private FROM github_files f LEFT JOIN github_repos r ON r.full_name = f.repo WHERE f.repo = ? COLLATE NOCASE AND f.path = ?`,
		repo,
		path
	).catch(() => null);
	if (!row || (!includePrivate && row.is_private)) return null;
	if (row.r2_key && env.FILES) {
		const obj = await env.FILES.get(row.r2_key).catch(() => null);
		if (obj) return { file: row, content: await obj.text() };
	}
	// On-demand fallback for large or not-yet-cached public text files.
	if (isMirrorableTextFile(row.path, Math.min(row.size || 1, MAX_CODE_BYTES))) {
		const repoRow = await first<{ default_branch: string; private: number }>(env.DB, 'SELECT default_branch, private FROM github_repos WHERE full_name = ?', row.repo).catch(() => null);
		const branch = repoRow?.default_branch || 'main';
		const token = env.HIVE_DISPATCH_TOKEN || env.GITHUB_DISPATCH_TOKEN || '';
		const encodedPath = row.path.split('/').map(encodeURIComponent).join('/');
		const res = await fetch(`https://raw.githubusercontent.com/${row.repo}/${encodeURIComponent(branch)}/${encodedPath}`, {
			headers: repoRow?.private && token ? { Authorization: `Bearer ${token}`, 'User-Agent': 'agenticaiuw-hub' } : { 'User-Agent': 'agenticaiuw-hub' },
			signal: AbortSignal.timeout(8_000)
		}).catch(() => null);
		if (res?.ok) {
			const text = await res.text();
			if (env.FILES && text.length <= MAX_CODE_BYTES) {
				const key = `github-mirror/${row.repo}/${row.path}`;
				await env.FILES.put(key, text, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } }).catch(() => {});
				await run(env.DB, 'UPDATE github_files SET r2_key = ?, snippet = ? WHERE repo = ? AND path = ?', key, text.replace(/\s+/g, ' ').trim().slice(0, 420), row.repo, row.path).catch(() => {});
			}
			return { file: row, content: text };
		}
	}
	if (!row.snippet) return { file: row, content: '', binary: !isMirrorableTextFile(row.path, Math.min(row.size || 1, MAX_CODE_BYTES)) };
	return { file: row, content: row.snippet, truncated: true };
}
