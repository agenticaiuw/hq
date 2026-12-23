import { docToPlainText } from '../doc-html.ts';
import { isExec } from '../perm.ts';
import { all, getMeta, setMeta } from './db.ts';
import type { Env, Viewer } from '../types.ts';

export const EMBEDDING_MODEL = '@cf/google/embeddinggemma-300m';
const EMBED_SYNC_INTERVAL_MS = 30 * 60_000;
export type EmbedKind = 'kb' | 'decision' | 'announcement' | 'github' | 'code' | 'discord' | 'person' | 'team' | 'subteam' | 'task' | 'board' | 'meeting' | 'update' | 'email' | 'contact' | 'file';
export type SemanticHit = { kind: EmbedKind; id: string; title: string; subtitle: string; href: string; score: number };
type SourceDoc = { kind: EmbedKind; item_id: string; title: string; subtitle: string; href: string; team_id: number | null; visibility: 'all' | 'exec' | 'team' | 'lead'; text: string };
type StoredEmbedding = { kind: EmbedKind; item_id: string; title: string; subtitle: string; href: string; team_id: number | null; visibility: string; embedding: string };

function hashText(s: string) {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
	return (h >>> 0).toString(16);
}

export async function embedTexts(ai: NonNullable<Env['AI']>, texts: string[]): Promise<number[][]> {
	if (!texts.length) return [];
	const out = (await ai.run(EMBEDDING_MODEL, { text: texts.map((t) => t.replace(/\s+/g, ' ').trim().slice(0, 1400) || ' ') })) as { data?: number[][] };
	return Array.isArray(out?.data) ? out.data : [];
}

export function cosineSimilarity(a: number[], b: number[]): number {
	const len = Math.min(a.length, b.length);
	if (!len) return 0;
	let dot = 0, na = 0, nb = 0;
	for (let i = 0; i < len; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
	const d = Math.sqrt(na) * Math.sqrt(nb);
	return d > 0 ? dot / d : 0;
}

async function collectHubDocs(db: D1Database): Promise<SourceDoc[]> {
	const [kbPages, people, teams, subteams, tasks, boardTasks, meetings, updates, emails, contacts, files, decisions, announcements, ghRepos, ghItems, ghFiles, discordMsgs] = await Promise.all([
		all<{ id: number; slug: string; title: string; area: string; audience: string; team_id: number | null; body: string | null }>(db, `SELECT p.id, p.slug, p.title, p.area, p.audience, p.team_id, (SELECT v.body FROM kb_versions v WHERE v.page_id = p.id ORDER BY v.id DESC LIMIT 1) AS body FROM kb_pages p LEFT JOIN teams t ON t.id = p.team_id WHERE p.removed_at = '' AND (p.team_id IS NULL OR t.archived = 0)`).catch(() => []),
		all<{ id: number; name: string; role: string; title: string; major: string | null; teams: string | null }>(db, `SELECT m.id, m.name, m.role, m.title, m.major, (SELECT group_concat(t.name, ', ') FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE tm.member_id = m.id AND t.archived = 0 AND t.kind != 'exec') AS teams FROM members m WHERE m.active = 1`).catch(() => []),
		all<{ id: number; name: string; kind: string; description: string | null }>(db, 'SELECT id, name, kind, description FROM teams WHERE archived = 0').catch(() => []),
		all<{ id: number; team_id: number; team_name: string; team_kind: string; name: string; description: string }>(db, 'SELECT s.id, s.team_id, t.name AS team_name, t.kind AS team_kind, s.name, s.description FROM subteams s JOIN teams t ON t.id = s.team_id WHERE s.archived = 0 AND t.archived = 0').catch(() => []),
		all<{ id: number; title: string; details: string; assignee: string; due_date: string; team_id: number | null; team_kind: string | null; status: string }>(db, `SELECT t.id, t.title, t.details, a.name AS assignee, t.due_date, t.team_id, tm.kind AS team_kind, t.status FROM tasks t JOIN members a ON a.id = t.assignee_id LEFT JOIN teams tm ON tm.id = t.team_id WHERE t.status != 'dropped' AND (t.team_id IS NULL OR tm.archived = 0) ORDER BY CASE WHEN t.status = 'open' THEN 0 ELSE 1 END, t.id DESC LIMIT 200`).catch(() => []),
		all<{ id: string; title: string; details: string; team_id: number; team_name: string; team_kind: string; due_date: string }>(db, `SELECT b.id, b.title, b.details, b.team_id, tm.name AS team_name, tm.kind AS team_kind, b.due_date FROM board_tasks b JOIN teams tm ON tm.id = b.team_id WHERE b.id IS NOT NULL AND b.id != '' AND b.status != 'dropped' AND tm.archived = 0 ORDER BY CASE WHEN b.status != 'done' THEN 0 ELSE 1 END, b.created_at DESC LIMIT 160`).catch(() => []),
		all<{ id: number; title: string; date: string; agenda: string; notes: string; team_id: number | null; team_kind: string | null; all_leads: number; kind: string }>(db, 'SELECT m.id, m.title, m.date, m.agenda, m.notes, m.team_id, t.kind AS team_kind, m.all_leads, m.kind FROM meetings m LEFT JOIN teams t ON t.id = m.team_id WHERE m.team_id IS NULL OR t.archived = 0 ORDER BY m.date DESC, m.id DESC LIMIT 60').catch(() => []),
		all<{ meeting_id: number; member_id: number; member_name: string; meeting_title: string; meeting_date: string; team_id: number | null; team_kind: string | null; all_leads: number; body: string }>(db, 'SELECT u.meeting_id, u.member_id, mb.name AS member_name, m.title AS meeting_title, m.date AS meeting_date, m.team_id, t.kind AS team_kind, m.all_leads, u.body FROM meeting_updates u JOIN members mb ON mb.id = u.member_id JOIN meetings m ON m.id = u.meeting_id LEFT JOIN teams t ON t.id = m.team_id WHERE m.team_id IS NULL OR t.archived = 0 ORDER BY u.updated_at DESC LIMIT 80').catch(() => []),
		all<{ id: number; subject: string; last_at: string; sender: string; snippet: string }>(db, `SELECT t.id, t.subject, t.last_at, COALESCE((SELECT COALESCE(NULLIF(m.from_name, ''), m.from_email) FROM inbox_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1), '') AS sender, COALESCE((SELECT substr(m.text, 1, 900) FROM inbox_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1), '') AS snippet FROM inbox_threads t ORDER BY t.last_at DESC, t.id DESC LIMIT 100`).catch(() => []),
		all<{ id: number; name: string; organization: string; kind: string; status: string; amount: string; outcome: string; notes: string }>(db, 'SELECT id, name, organization, kind, status, amount, outcome, notes FROM outreach ORDER BY updated_at DESC LIMIT 120').catch(() => []),
		all<{ key: string; name: string; team_id: number | null; team_kind: string | null; folder: string; team_name: string | null }>(db, `SELECT f.key, f.name, f.team_id, t.kind AS team_kind, f.folder, t.name AS team_name FROM club_files f LEFT JOIN teams t ON t.id = f.team_id WHERE f.removed_at = '' AND (f.team_id IS NULL OR t.archived = 0) ORDER BY f.updated_at DESC LIMIT 120`).catch(() => []),
		all<{ id: number; title: string; rule: string; rationale: string; scope: string; status: string; team_id: number | null; team_name: string | null; owner_name: string | null }>(db, `SELECT d.id, d.title, d.rule, d.rationale, d.scope, d.status, d.team_id, t.name AS team_name, ow.name AS owner_name FROM club_decisions d LEFT JOIN teams t ON t.id = d.team_id LEFT JOIN members ow ON ow.id = d.owner_id WHERE d.status IN ('active', 'proposed') ORDER BY d.updated_at DESC LIMIT 120`).catch(() => []),
		all<{ id: number; title: string; body: string; team_id: number | null; team_name: string | null; team_kind: string | null; created_at: string }>(db, `SELECT a.id, a.title, a.body, a.team_id, t.name AS team_name, t.kind AS team_kind, a.created_at FROM announcements a LEFT JOIN teams t ON t.id = a.team_id ORDER BY a.created_at DESC LIMIT 60`).catch(() => []),
		all<{ full_name: string; description: string; language: string; readme: string; private: number }>(db, 'SELECT full_name, description, language, substr(readme, 1, 1000) AS readme, private FROM github_repos ORDER BY pushed_at DESC LIMIT 30').catch(() => []),
		all<{ repo: string; number: number; kind: string; title: string; state: string; author_login: string; html_url: string; body_snippet: string; is_private: number }>(db, 'SELECT g.repo, g.number, g.kind, g.title, g.state, g.author_login, g.html_url, g.body_snippet, COALESCE(r.private, 0) AS is_private FROM github_items g LEFT JOIN github_repos r ON r.full_name = g.repo ORDER BY g.updated_at DESC LIMIT 80').catch(() => []),
		all<{ repo: string; path: string; snippet: string; is_private: number }>(db, "SELECT f.repo, f.path, f.snippet, COALESCE(r.private, 1) AS is_private FROM github_files f LEFT JOIN github_repos r ON r.full_name = f.repo WHERE f.snippet != '' ORDER BY f.synced_at DESC LIMIT 140").catch(() => []),
		all<{ id: string; channel_id: string; channel_name: string; is_private: number; author_name: string; content: string; created_at: string }>(db, `SELECT m.id, m.channel_id, COALESCE(c.name, m.channel_id) AS channel_name, COALESCE(c.is_private, 1) AS is_private, m.author_name, m.content, m.created_at FROM discord_messages m LEFT JOIN discord_channels c ON c.id = m.channel_id WHERE m.deleted_at = '' AND m.author_bot = 0 AND length(trim(m.content)) >= 20 ORDER BY m.created_at DESC LIMIT 160`).catch(() => [])
	]);

	return [
		...decisions.map((d): SourceDoc => {
			const scope = d.scope === 'club' ? 'Club-wide' : d.scope === 'all_leads' ? 'All Leads' : d.scope === 'exec' ? 'Exec Board' : d.team_name || 'Team';
			const visibility: SourceDoc['visibility'] = d.scope === 'exec' ? 'exec' : d.scope === 'all_leads' ? 'lead' : d.scope === 'team' ? 'team' : 'all';
			return { kind: 'decision', item_id: String(d.id), title: d.title, subtitle: `${d.status === 'active' ? 'Active' : 'Proposed'} · ${scope}`, href: `/decisions/${d.id}`, team_id: d.team_id, visibility, text: `Decision (${d.status}, ${scope}): ${d.title}. ${d.rule} ${d.rationale} ${d.owner_name ?? ''}` };
		}),
		...kbPages.map((k): SourceDoc => {
			const isTeam = k.team_id != null;
			const title = isTeam && !/(document|doc|page)$/i.test(k.title.trim()) ? `${k.title} Team Document` : k.title;
			return { kind: 'kb', item_id: k.slug, title, subtitle: isTeam ? 'Team document' : `Knowledge base${k.area ? ` · ${k.area}` : ''}`, href: `/handbook/${k.slug}`, team_id: k.team_id, visibility: k.audience === 'execs' ? 'exec' : 'all', text: `${title}. ${k.area}. ${docToPlainText(k.body ?? '')}` };
		}),
		...people.map((p): SourceDoc => ({ kind: 'person', item_id: String(p.id), title: p.name, subtitle: [p.title || (p.role === 'exec' ? 'Exec' : ''), p.teams].filter(Boolean).join(' · '), href: `/people/${p.id}`, team_id: null, visibility: 'all', text: `Person: ${p.name}. ${p.role} ${p.title}. ${p.major ?? ''}. ${p.teams ?? ''}` })),
		...teams.map((t): SourceDoc => ({ kind: 'team', item_id: String(t.id), title: t.name, subtitle: t.kind === 'exec' ? 'Exec team' : 'Team', href: `/teams/${t.id}`, team_id: t.id, visibility: t.kind === 'exec' ? 'exec' : 'all', text: `Team: ${t.name} (${t.kind}). ${t.description ?? ''}` })),
		...subteams.map((s): SourceDoc => ({ kind: 'subteam', item_id: String(s.id), title: `${s.team_name} · ${s.name}`, subtitle: `Subteam of ${s.team_name}`, href: `/teams/${s.team_id}/subteams/${s.id}`, team_id: s.team_id, visibility: s.team_kind === 'exec' ? 'exec' : 'all', text: `Subteam: ${s.name} under ${s.team_name}. ${s.description}` })),
		...tasks.map((t): SourceDoc => ({ kind: 'task', item_id: String(t.id), title: t.title, subtitle: `${t.assignee} · due ${t.due_date}${t.status === 'done' ? ' · Done' : ''}`, href: `/tasks/${t.id}`, team_id: t.team_id, visibility: t.team_id == null || t.team_kind === 'exec' ? 'exec' : 'team', text: `Task: ${t.title}. ${t.assignee}. Due ${t.due_date}. ${t.details}` })),
		...boardTasks.map((b): SourceDoc => ({ kind: 'board', item_id: b.id, title: b.title, subtitle: `${b.team_name} · due ${b.due_date}`, href: `/board-tasks/${b.id}`, team_id: b.team_id, visibility: b.team_kind === 'exec' ? 'exec' : 'team', text: `Board task: ${b.title}. ${b.team_name}. Due ${b.due_date}. ${b.details}` })),
		...meetings.map((m): SourceDoc => ({ kind: 'meeting', item_id: String(m.id), title: m.title, subtitle: m.date, href: `/meetings/${m.id}`, team_id: m.team_id, visibility: m.all_leads ? 'lead' : m.team_kind === 'exec' ? 'exec' : m.kind === 'event' ? 'all' : 'team', text: `Meeting: ${m.title} on ${m.date}. ${docToPlainText(m.agenda)} ${docToPlainText(m.notes)}` })),
		...updates.map((u): SourceDoc => ({ kind: 'update', item_id: `${u.meeting_id}:${u.member_id}`, title: `${u.member_name} — ${u.meeting_title}`, subtitle: `Update · ${u.meeting_date}`, href: `/meetings/${u.meeting_id}#updates`, team_id: u.team_id, visibility: u.all_leads ? 'lead' : u.team_kind === 'exec' ? 'exec' : 'team', text: `Update by ${u.member_name} for ${u.meeting_title} (${u.meeting_date}): ${docToPlainText(u.body)}` })),
		...emails.map((e): SourceDoc => ({ kind: 'email', item_id: String(e.id), title: e.subject || '(no subject)', subtitle: [e.sender, e.last_at?.slice(0, 10)].filter(Boolean).join(' · '), href: `/email/${e.id}`, team_id: null, visibility: 'exec', text: `Email: ${e.subject}. From ${e.sender}. ${e.snippet}` })),
		...contacts.map((c): SourceDoc => ({ kind: 'contact', item_id: String(c.id), title: c.organization && c.name ? `${c.organization} (${c.name})` : c.organization || c.name, subtitle: [c.kind, c.status, c.amount].filter(Boolean).join(' · '), href: `/outreach/${c.id}`, team_id: null, visibility: 'exec', text: `Outreach/Grants: ${c.name} at ${c.organization}. ${c.kind} ${c.status} ${c.amount} ${c.outcome} ${c.notes}` })),
		...files.map((f): SourceDoc => ({ kind: 'file', item_id: f.key, title: f.name, subtitle: [f.team_name || 'Club file', f.folder].filter(Boolean).join(' · '), href: `/files/${encodeURIComponent(f.key)}`, team_id: f.team_id, visibility: f.team_kind === 'exec' ? 'exec' : f.team_id == null ? 'all' : 'team', text: `File: ${f.name}. ${f.team_name ?? 'Club'} ${f.folder}` })),
		...announcements.map((a): SourceDoc => ({ kind: 'announcement', item_id: String(a.id), title: a.title, subtitle: [a.team_name || 'Club', a.created_at.slice(0, 10)].join(' · '), href: `/announcements/${a.id}`, team_id: a.team_id, visibility: a.team_kind === 'exec' ? 'exec' : 'all', text: `Announcement: ${a.title}. ${docToPlainText(a.body)}` })),
		...ghRepos.map((r): SourceDoc => ({ kind: 'code', item_id: `repo:${r.full_name}`, title: r.full_name, subtitle: [r.language || 'Repository', r.description].filter(Boolean).join(' · ').slice(0, 120), href: `/github?repo=${encodeURIComponent(r.full_name)}`, team_id: null, visibility: r.private ? 'exec' : 'all', text: `GitHub repo ${r.full_name} (${r.language}): ${r.description}. ${r.readme}` })),
		...ghItems.map((g): SourceDoc => ({ kind: 'github', item_id: `${g.repo}#${g.number}`, title: `${g.repo.split('/').pop()}#${g.number}: ${g.title}`, subtitle: `${g.kind === 'pr' ? 'PR' : 'Issue'} · ${g.state}${g.author_login ? ` · @${g.author_login}` : ''}`, href: g.html_url, team_id: null, visibility: g.is_private ? 'exec' : 'all', text: `GitHub ${g.kind} ${g.repo}#${g.number}: ${g.title} (${g.state}, ${g.author_login}). ${g.body_snippet}` })),
		...ghFiles.map((f): SourceDoc => ({ kind: 'code', item_id: `${f.repo}:${f.path}`, title: f.path, subtitle: f.repo, href: `/github?repo=${encodeURIComponent(f.repo)}&path=${encodeURIComponent(f.path)}`, team_id: null, visibility: f.is_private ? 'exec' : 'all', text: `Code file ${f.repo}/${f.path}: ${f.snippet}` })),
		...discordMsgs.map((m): SourceDoc => ({ kind: 'discord', item_id: m.id, title: `#${m.channel_name} · ${m.author_name}`, subtitle: `${m.created_at.slice(0, 10)} · ${m.content.replace(/\s+/g, ' ').slice(0, 100)}`, href: `/discord?channel=${encodeURIComponent(m.channel_id)}#msg-${m.id}`, team_id: null, visibility: m.is_private ? 'exec' : 'all', text: `Discord #${m.channel_name} by ${m.author_name}: ${m.content}` }))
	];
}

export async function syncHubEmbeddings(env: Env, maxPerRun = 80): Promise<{ embedded: number; total: number }> {
	if (!env.AI) return { embedded: 0, total: 0 };
	const docs = await collectHubDocs(env.DB);
	const existingRows = await all<{ kind: string; item_id: string; text_hash: string }>(env.DB, 'SELECT kind, item_id, text_hash FROM hub_embeddings').catch(() => []);
	const existing = new Map(existingRows.map((r) => [`${r.kind}:${r.item_id}`, r.text_hash]));
	const currentKeys = new Set<string>();
	const toEmbed: (SourceDoc & { hash: string })[] = [];
	for (const d of docs) {
		const key = `${d.kind}:${d.item_id}`;
		currentKeys.add(key);
		const hash = hashText(`${d.title}\n${d.subtitle}\n${d.text}`);
		if (existing.get(key) !== hash) toEmbed.push({ ...d, hash });
	}
	let embedded = 0;
	for (let i = 0; i < Math.min(toEmbed.length, maxPerRun); i += 20) {
		const chunk = toEmbed.slice(i, Math.min(i + 20, maxPerRun));
		const vectors = await embedTexts(env.AI, chunk.map((c) => c.text));
		if (vectors.length !== chunk.length) continue;
		await env.DB.batch(
			chunk.map((c, j) =>
				env.DB
					.prepare(
						`INSERT INTO hub_embeddings (kind, item_id, title, subtitle, href, team_id, visibility, text_hash, embedding, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
						 ON CONFLICT (kind, item_id) DO UPDATE SET title=excluded.title, subtitle=excluded.subtitle, href=excluded.href, team_id=excluded.team_id, visibility=excluded.visibility, text_hash=excluded.text_hash, embedding=excluded.embedding, updated_at=excluded.updated_at`
					)
					.bind(c.kind, c.item_id, c.title, c.subtitle, c.href, c.team_id, c.visibility, c.hash, JSON.stringify(vectors[j]))
			)
		);
		embedded += chunk.length;
	}
	const stale = existingRows.filter((r) => !currentKeys.has(`${r.kind}:${r.item_id}`)).slice(0, 50);
	if (stale.length) await env.DB.batch(stale.map((r) => env.DB.prepare('DELETE FROM hub_embeddings WHERE kind = ? AND item_id = ?').bind(r.kind, r.item_id)));
	return { embedded, total: docs.length };
}

export async function syncHubEmbeddingsQuietly(env: Env) {
	try {
		if (!env.AI) return;
		const last = await getMeta(env.DB, 'embeddings_synced_at').catch(() => null);
		if (last && Date.now() - Date.parse(last) < EMBED_SYNC_INTERVAL_MS) return;
		await setMeta(env.DB, 'embeddings_synced_at', new Date().toISOString()).catch(() => {});
		await syncHubEmbeddings(env, 60);
	} catch (e) {
		console.error('[embeddings]', e);
	}
}

export function canSeeEmbeddingRow(v: Viewer, r: Pick<StoredEmbedding, 'visibility' | 'team_id'>): boolean {
	if (isExec(v)) return true;
	if (r.visibility === 'all') return true;
	if (r.visibility === 'lead') return v.leadOf.size > 0;
	if (r.visibility === 'team') return r.team_id != null && v.teamIds.has(r.team_id);
	return false; // fail closed on 'exec' or unknown tiers
}

export async function semanticSearchHub(env: Env, v: Viewer, query: string, kind: EmbedKind | 'all' = 'all', limit = 8): Promise<SemanticHit[]> {
	if (!env.AI || query.trim().length < 2) return [];
	const [qVec] = await embedTexts(env.AI, [query]);
	if (!qVec?.length) return [];
	const exec = isExec(v);
	const clauses: string[] = [];
	const params: (string | number)[] = [];
	if (kind !== 'all') { clauses.push('kind = ?'); params.push(kind); }
	if (!exec) {
		const allowed = v.leadOf.size > 0 ? "('all', 'lead', 'team')" : "('all', 'team')";
		clauses.push(`visibility IN ${allowed}`);
	}
	const rows = await all<StoredEmbedding>(
		env.DB,
		`SELECT kind, item_id, title, subtitle, href, team_id, visibility, embedding FROM hub_embeddings${clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''}`,
		...params
	).catch(() => []);
	const scored: SemanticHit[] = [];
	for (const r of rows) {
		if (!canSeeEmbeddingRow(v, r)) continue;
		try {
			const score = cosineSimilarity(qVec, JSON.parse(r.embedding) as number[]);
			if (score >= 0.32) scored.push({ kind: r.kind, id: r.item_id, title: r.title, subtitle: r.subtitle, href: r.href, score });
		} catch {}
	}
	return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}
