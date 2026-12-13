import { todayIn } from '../dates.ts';
import {
	canManageDecision, canSeeDecision, canVoteOnDecision, computeVoteStats, defaultMeetingDecisionTarget, isPastDecision, isPresident,
	normalizeDecisionVote, normalizeScope, normalizeStatus, scopeLabel,
	type DecisionRow, type DecisionScope, type DecisionStatus, type DecisionVoteChoice, type DecisionVoteRow, type DecisionVoteStats
} from '../decisions.ts';
import type { LiveDecisionBlock } from '../meetings.ts';
import { isExec } from '../perm.ts';
import type { Viewer } from '../types.ts';
import { all, first, nowIso, run, type Param } from './db.ts';

const DECISION_SELECT = `
	SELECT d.*, t.name AS team_name, t.kind AS team_kind, ow.name AS owner_name,
	       m.title AS source_meeting_title, m.date AS source_meeting_date, m.all_leads AS source_meeting_all_leads, m.kind AS source_meeting_kind, smt.name AS source_meeting_team_name,
	       rep.title AS replaces_title, sup.title AS superseded_by_title, cr.name AS created_by_name,
	       (SELECT COUNT(*) FROM club_decision_votes dv WHERE dv.decision_id = d.id AND dv.vote = 'agree') AS agree_count,
	       (SELECT COUNT(*) FROM club_decision_votes dv WHERE dv.decision_id = d.id AND dv.vote = 'tweak') AS tweak_count,
	       (SELECT COUNT(*) FROM club_decision_votes dv WHERE dv.decision_id = d.id AND dv.vote = 'disagree') AS disagree_count
	FROM club_decisions d
	LEFT JOIN teams t ON t.id = d.team_id
	LEFT JOIN members ow ON ow.id = d.owner_id
	LEFT JOIN meetings m ON m.id = d.source_meeting_id
	LEFT JOIN teams smt ON smt.id = m.team_id
	LEFT JOIN club_decisions rep ON rep.id = d.replaces_id
	LEFT JOIN club_decisions sup ON sup.id = d.superseded_by
	LEFT JOIN members cr ON cr.id = d.created_by`;

const cleanDate = (raw: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(raw ?? '').trim()) ? String(raw).trim() : '');
const posId = (v: number | null | undefined) => (v && v > 0 ? v : null);

export async function listVisibleDecisions(
	db: D1Database,
	v: Viewer,
	opts: { status?: DecisionStatus | 'all' | 'past'; scope?: DecisionScope | 'all'; teamId?: number | null; meetingId?: number | null; limit?: number } = {}
): Promise<DecisionRow[]> {
	const where = ['1=1'];
	const params: Param[] = [];
	if (opts.status === 'past') where.push("d.status IN ('superseded', 'retired')");
	else if (opts.status === 'active') where.push("d.status IN ('active', 'rejected')");
	else if (opts.status && opts.status !== 'all') (where.push('d.status = ?'), params.push(opts.status));
	if (opts.scope && opts.scope !== 'all') (where.push('d.scope = ?'), params.push(opts.scope));
	if (opts.teamId) (where.push('d.team_id = ?'), params.push(opts.teamId));
	if (opts.meetingId) (where.push('d.source_meeting_id = ?'), params.push(opts.meetingId));
	const rows = await all<DecisionRow>(
		db,
		`${DECISION_SELECT} WHERE ${where.join(' AND ')}
		 ORDER BY CASE d.status WHEN 'active' THEN 0 WHEN 'rejected' THEN 0 WHEN 'proposed' THEN 1 WHEN 'superseded' THEN 2 ELSE 3 END,
		 COALESCE(NULLIF(d.decided_on, ''), substr(d.created_at, 1, 10)) DESC, d.id DESC LIMIT ?`,
		...params, Math.max(1, Math.min(200, opts.limit ?? 100))
	).catch(() => []);
	return rows.filter((d) => canSeeDecision(v, d));
}

export async function getDecisionById(db: D1Database, v: Viewer, id: number): Promise<DecisionRow | null> {
	if (!Number.isInteger(id) || id < 1) return null;
	const row = await first<DecisionRow>(db, `${DECISION_SELECT} WHERE d.id = ?`, id).catch(() => null);
	return row && canSeeDecision(v, row) ? row : null;
}

async function requireDecision(db: D1Database, v: Viewer, id: number) {
	const row = await getDecisionById(db, v, id);
	if (!row) throw new Error('Decision not found');
	return row;
}

export const listDecisionVotes = (db: D1Database, decisionId: number) =>
	all<DecisionVoteRow>(
		db,
		`SELECT dv.id, dv.decision_id, dv.member_id, m.name AS member_name, dv.vote, dv.reason, dv.voted_at
		 FROM club_decision_votes dv JOIN members m ON m.id = dv.member_id WHERE dv.decision_id = ?
		 ORDER BY CASE dv.vote WHEN 'disagree' THEN 0 WHEN 'tweak' THEN 1 ELSE 2 END, dv.voted_at ASC`,
		decisionId
	).catch(() => []);

export const listDecisionsSupersededBy = async (db: D1Database, v: Viewer, decisionId: number) =>
	(await all<DecisionRow>(db, `${DECISION_SELECT} WHERE d.superseded_by = ? ORDER BY d.decided_on DESC, d.id DESC`, decisionId).catch(() => [])).filter((d) => canSeeDecision(v, d));

export const listPendingOverturns = async (db: D1Database, v: Viewer, targetId: number) =>
	(await all<DecisionRow>(db, `${DECISION_SELECT} WHERE d.replaces_id = ? AND d.status = 'proposed' ORDER BY d.created_at DESC`, targetId).catch(() => [])).filter((d) => canSeeDecision(v, d));

export const activeDecisionsForTeam = (db: D1Database, v: Viewer, teamId: number) =>
	listVisibleDecisions(db, v, { status: 'active', scope: 'team', teamId, limit: 25 });

export async function activeDecisionsForHome(db: D1Database, v: Viewer, limit = 8): Promise<DecisionRow[]> {
	const rows = await listVisibleDecisions(db, v, { status: 'active', limit: 60 });
	return rows.filter((d) =>
		d.scope === 'club' ||
		(d.scope === 'all_leads' && (isExec(v) || v.leadOf.size > 0)) ||
		(d.scope === 'exec' && isExec(v)) ||
		(d.scope === 'team' && d.team_id !== null && (v.teamIds.has(d.team_id) || v.leadOf.has(d.team_id)))
	).slice(0, limit);
}

export const decisionsFromMeeting = (db: D1Database, v: Viewer, meetingId: number) =>
	listVisibleDecisions(db, v, { meetingId, limit: 30 });

type DecisionWriteInput = {
	title: string; rule?: string; rationale?: string; scope?: DecisionScope; teamId?: number | null;
	status?: DecisionStatus; ownerId?: number | null; decidedOn?: string; reviewOn?: string;
	sourceMeetingId?: number | null; sourceRoundId?: number | null; voteSummary?: string;
	decidedHow?: string; replacesId?: number | null; kbSlug?: string; creatorVoteReason?: string;
};

async function syncVoteSummary(db: D1Database, decisionId: number): Promise<DecisionVoteStats> {
	const stats = computeVoteStats(await listDecisionVotes(db, decisionId));
	await run(db, 'UPDATE club_decisions SET vote_summary = ? WHERE id = ?', stats.summary, decisionId);
	return stats;
}

export async function createDecision(db: D1Database, v: Viewer, input: DecisionWriteInput, zone = 'America/Chicago'): Promise<{ id: number; status: DecisionStatus }> {
	const title = input.title.trim().slice(0, 600);
	if (!title) throw new Error('Title is required');
	if (!isExec(v) && v.leadOf.size === 0) throw new Error('Only execs and team leads can propose decisions');

	let scope = normalizeScope(input.scope);
	const teamId = scope === 'team' ? posId(input.teamId) : null;
	if (scope === 'team' && !teamId) scope = 'club';
	if (!isExec(v)) {
		if (scope === 'exec') throw new Error('Only execs can propose Exec Board decisions');
		if (scope === 'team' && (!teamId || !v.leadOf.has(teamId))) throw new Error('You can only propose team decisions for teams you lead');
	}

	const president = isPresident(v);
	let status = normalizeStatus(input.status ?? 'proposed');
	let decidedHow = (input.decidedHow ?? '').trim();
	if (status === 'active') {
		if ((decidedHow === 'majority_vote' || decidedHow === 'summary') && canManageDecision(v, { scope, team_id: teamId })) { /* backed by meeting vote or summary */ }
		else if (president) decidedHow ||= 'president_decision';
		else { status = 'proposed'; decidedHow = ''; }
	}

	const now = nowIso(), replacesId = posId(input.replacesId), sourceRoundId = posId(input.sourceRoundId);
	if (replacesId) {
		const target = await getDecisionById(db, v, replacesId);
		if (!target) throw new Error('Target decision not found');
		if (status === 'active' && !president && !canManageDecision(v, target)) throw new Error('You do not have permission to supersede that decision');
	}
	const res = await run(
		db,
		`INSERT INTO club_decisions (title, rule, rationale, scope, team_id, status, owner_id, decided_on, review_on, source_meeting_id, source_round_id, vote_summary, decided_how, replaces_id, kb_slug, created_by, updated_by, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		title, (input.rule ?? '').trim().slice(0, 4000), (input.rationale ?? '').trim().slice(0, 4000),
		scope, teamId, status, posId(input.ownerId) ?? v.id,
		cleanDate(input.decidedOn) || (status === 'active' ? todayIn(zone) : ''), cleanDate(input.reviewOn),
		posId(input.sourceMeetingId), sourceRoundId, (input.voteSummary ?? '').trim().slice(0, 120),
		decidedHow, replacesId, (input.kbSlug ?? '').trim().slice(0, 160), v.id, v.id, now, now
	);
	const newId = Number(res.meta.last_row_id);
	if (!sourceRoundId && input.creatorVoteReason?.trim()) {
		await run(db, "INSERT OR IGNORE INTO club_decision_votes (decision_id, member_id, vote, reason, voted_at) VALUES (?, ?, 'agree', ?, ?)", newId, v.id, input.creatorVoteReason.trim().slice(0, 600), now);
		await syncVoteSummary(db, newId);
	}
	if (status === 'active' && replacesId) {
		await run(db, "UPDATE club_decisions SET status = 'superseded', superseded_by = ?, updated_by = ?, updated_at = ? WHERE id = ?", newId, v.id, now, replacesId);
	}
	return { id: newId, status };
}

export async function castDecisionVote(db: D1Database, v: Viewer, decisionId: number, rawVote: string, reason = ''): Promise<DecisionVoteStats> {
	const existing = await requireDecision(db, v, decisionId);
	if (!canVoteOnDecision(v, existing)) throw new Error('You cannot vote on this decision');
	if (existing.status !== 'proposed') throw new Error('Voting is only open on proposed decisions');
	const vote = normalizeDecisionVote(rawVote);
	if (!vote) throw new Error('Pick Yes, Refine, or No');
	const cleanReason = reason.trim().slice(0, 600);
	if (!cleanReason) throw new Error('Please explain your reasoning before recording your vote');
	await run(
		db,
		`INSERT INTO club_decision_votes (decision_id, member_id, vote, reason, voted_at) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(decision_id, member_id) DO UPDATE SET vote = excluded.vote, reason = excluded.reason, voted_at = excluded.voted_at`,
		decisionId, v.id, vote, cleanReason, nowIso()
	);
	return syncVoteSummary(db, decisionId);
}

export async function confirmDecision(db: D1Database, v: Viewer, decisionId: number, zone = 'America/Chicago'): Promise<DecisionRow> {
	const existing = await requireDecision(db, v, decisionId);
	if (existing.status !== 'proposed') throw new Error('Only proposed decisions can be confirmed');
	const president = isPresident(v);
	if (!president && !canManageDecision(v, existing)) throw new Error('You do not have permission to confirm this decision');
	if (existing.replaces_id) {
		const target = await getDecisionById(db, v, existing.replaces_id);
		if (!target || (!president && !canManageDecision(v, target))) throw new Error('You do not have permission to supersede the target decision');
	}
	const stats = await syncVoteSummary(db, decisionId);
	if (!stats.hasMajority && !president) throw new Error('A majority vote (>50% Yes) is required to confirm this decision (only the President can override)');
	const now = nowIso();
	await run(
		db,
		"UPDATE club_decisions SET status = 'active', decided_on = ?, decided_how = ?, vote_summary = ?, updated_by = ?, updated_at = ? WHERE id = ?",
		existing.decided_on || todayIn(zone), stats.hasMajority ? 'majority_vote' : 'president_decision', stats.summary, v.id, now, decisionId
	);
	if (existing.replaces_id) {
		await run(db, "UPDATE club_decisions SET status = 'superseded', superseded_by = ?, updated_by = ?, updated_at = ? WHERE id = ?", decisionId, v.id, now, existing.replaces_id);
	}
	return (await getDecisionById(db, v, decisionId))!;
}

export async function rejectDecision(db: D1Database, v: Viewer, decisionId: number, zone = 'America/Chicago'): Promise<DecisionRow> {
	const existing = await requireDecision(db, v, decisionId);
	const president = isPresident(v);
	if (!president && !canManageDecision(v, existing)) throw new Error('You do not have permission to reject this decision');
	if (existing.status === 'active' && !president) throw new Error('Only the President can reject an active decision directly');
	const stats = await syncVoteSummary(db, decisionId);
	const how = stats.total > 0 && !stats.hasMajority ? 'majority_reject' : president ? 'president_reject' : 'majority_reject';
	await run(
		db,
		"UPDATE club_decisions SET status = 'rejected', decided_on = ?, decided_how = ?, vote_summary = ?, updated_by = ?, updated_at = ? WHERE id = ?",
		existing.decided_on || todayIn(zone), how, stats.summary, v.id, nowIso(), decisionId
	);
	return (await getDecisionById(db, v, decisionId))!;
}

export async function retireOrVetoDecision(db: D1Database, v: Viewer, decisionId: number, note = ''): Promise<DecisionRow> {
	const existing = await requireDecision(db, v, decisionId);
	const president = isPresident(v);
	const isLive = existing.status === 'active' || existing.status === 'rejected';
	if (isLive && !president) throw new Error('Overturning an active decision requires a replacement proposal with majority vote (or President authority)');
	if (!president && !canManageDecision(v, existing) && existing.created_by !== v.id) throw new Error('You do not have permission to retire this decision');
	const how = president ? (isLive ? 'president_override' : 'president_veto') : '';
	const extra = note.trim() ? `\n\n${isLive ? 'Overturn note' : 'Close note'} (${v.name}): ${note.trim()}` : '';
	await run(
		db,
		"UPDATE club_decisions SET status = 'retired', decided_how = CASE WHEN ? != '' THEN ? ELSE decided_how END, rationale = ?, updated_by = ?, updated_at = ? WHERE id = ?",
		how, how, `${existing.rationale}${extra}`.trim().slice(0, 4000), v.id, nowIso(), decisionId
	);
	return (await getDecisionById(db, v, decisionId))!;
}

export async function updateDecision(db: D1Database, v: Viewer, id: number, patch: Partial<DecisionWriteInput>): Promise<DecisionRow> {
	const existing = await requireDecision(db, v, id);
	const president = isPresident(v);
	if (!president && !canManageDecision(v, existing)) throw new Error('You do not have permission to edit this decision');
	const title = patch.title !== undefined ? patch.title.trim().slice(0, 600) : existing.title;
	if (!title) throw new Error('Title is required');
	const nextScope = patch.scope !== undefined ? normalizeScope(patch.scope) : existing.scope;
	const nextTeamId = nextScope === 'team' ? (patch.teamId !== undefined ? posId(patch.teamId) : existing.team_id) : null;
	if (!president && !canManageDecision(v, { scope: nextScope, team_id: nextTeamId })) throw new Error('You can only place decisions under a scope you manage');
	await run(
		db,
		'UPDATE club_decisions SET title = ?, rule = ?, rationale = ?, scope = ?, team_id = ?, owner_id = ?, decided_on = ?, review_on = ?, kb_slug = ?, updated_by = ?, updated_at = ? WHERE id = ?',
		title,
		patch.rule !== undefined ? patch.rule.trim().slice(0, 4000) : existing.rule,
		patch.rationale !== undefined ? patch.rationale.trim().slice(0, 4000) : existing.rationale,
		nextScope, nextTeamId,
		patch.ownerId !== undefined ? posId(patch.ownerId) : existing.owner_id,
		patch.decidedOn !== undefined ? cleanDate(patch.decidedOn) : existing.decided_on,
		patch.reviewOn !== undefined ? cleanDate(patch.reviewOn) : existing.review_on,
		patch.kbSlug !== undefined ? patch.kbSlug.trim().slice(0, 160) : existing.kb_slug,
		v.id, nowIso(), id
	);
	return (await getDecisionById(db, v, id))!;
}

export async function proposeOrApplyOverturn(db: D1Database, v: Viewer, oldId: number, replacement: DecisionWriteInput & { presidentImmediate?: boolean }, zone = 'America/Chicago') {
	const existing = await requireDecision(db, v, oldId);
	if (!isExec(v) && v.leadOf.size === 0) throw new Error('Only execs and team leads can propose overturning a decision');
	const president = isPresident(v);
	const immediate = !!replacement.presidentImmediate && president;
	const created = await createDecision(db, v, {
		...replacement,
		// Only President may re-scope an overturn; everyone else inherits the target decision's scope.
		scope: president ? (replacement.scope ?? existing.scope) : existing.scope,
		teamId: president ? (replacement.teamId !== undefined ? replacement.teamId : existing.team_id) : existing.team_id,
		ownerId: replacement.ownerId ?? existing.owner_id,
		status: immediate ? 'active' : 'proposed',
		decidedHow: immediate ? 'president_override' : '',
		replacesId: oldId,
		creatorVoteReason: replacement.creatorVoteReason ?? ''
	}, zone);
	return { newId: created.id, status: created.status };
}

export async function promoteRoundToDecision(
	db: D1Database,
	v: Viewer,
	meetingId: number,
	roundId: number,
	opts: { title?: string; rule?: string; scope?: DecisionScope; teamId?: number | null; ownerId?: number | null; reviewOn?: string; replacesId?: number | null; presidentOverride?: boolean } = {},
	zone = 'America/Chicago'
): Promise<{ id: number; status: DecisionStatus; voteSummary: string; hasMajority: boolean }> {
	const [round, meeting, entries] = await Promise.all([
		first<{ id: number; prompt: string }>(db, 'SELECT id, prompt FROM meeting_rounds WHERE id = ? AND meeting_id = ?', roundId, meetingId),
		first<{ id: number; all_leads: number; team_id: number | null; team_kind: string | null }>(db, 'SELECT m.id, m.all_leads, m.team_id, t.kind AS team_kind FROM meetings m LEFT JOIN teams t ON t.id = m.team_id WHERE m.id = ?', meetingId),
		all<{ member_id: number; vote: string; body: string; updated_at: string }>(db, 'SELECT e.member_id, e.vote, e.body, e.updated_at FROM meeting_round_entries e WHERE e.round_id = ? ORDER BY e.updated_at', roundId)
	]);
	if (!round) throw new Error('Live round not found');
	if (!meeting) throw new Error('Meeting not found');
	const mappedVotes = entries
		.map((e) => ({ member_id: e.member_id, vote: normalizeDecisionVote(e.vote), reason: e.body.trim().slice(0, 600), voted_at: e.updated_at || nowIso() }))
		.filter((x): x is { member_id: number; vote: DecisionVoteChoice; reason: string; voted_at: string } => !!x.vote);
	const stats = computeVoteStats(mappedVotes);
	const fallback = defaultMeetingDecisionTarget(meeting);
	const scope: DecisionScope = opts.scope ?? fallback.scope;
	const teamId = opts.scope ? (opts.teamId ?? null) : fallback.teamId;
	const canAuto = (stats.hasMajority && canManageDecision(v, { scope, team_id: teamId })) || (isPresident(v) && !!opts.presidentOverride);
	const created = await createDecision(db, v, {
		title: (opts.title?.trim() || round.prompt).slice(0, 200), rule: (opts.rule?.trim() || '').slice(0, 4000),
		scope, teamId, status: canAuto ? 'active' : 'proposed', ownerId: opts.ownerId ?? v.id,
		reviewOn: opts.reviewOn, sourceMeetingId: meetingId, sourceRoundId: roundId,
		voteSummary: stats.summary, decidedHow: canAuto ? (stats.hasMajority ? 'majority_vote' : 'president_decision') : '',
		replacesId: opts.replacesId ?? null
	}, zone);
	if (mappedVotes.length) {
		await db.batch(
			mappedVotes.map((mv) =>
				db.prepare('INSERT OR REPLACE INTO club_decision_votes (decision_id, member_id, vote, reason, voted_at) VALUES (?, ?, ?, ?, ?)')
					.bind(created.id, mv.member_id, mv.vote, mv.reason, mv.voted_at)
			)
		);
	}
	return { id: created.id, status: created.status, voteSummary: stats.summary, hasMajority: stats.hasMajority };
}

export async function meetingDecisionBlocks(db: D1Database, v: Viewer, meetingId: number, agendaHtml = '', preloaded?: DecisionRow[]): Promise<Record<number, LiveDecisionBlock>> {
	const byId = new Map<number, DecisionRow>((preloaded ?? (await decisionsFromMeeting(db, v, meetingId))).map((d) => [d.id, d]));
	const missingIds: number[] = [];
	for (const m of agendaHtml.matchAll(/data-hub-block="decision"[^>]*data-id="(\d+)"|data-id="(\d+)"[^>]*data-hub-block="decision"/gi)) {
		const eid = Number(m[1] ?? m[2]);
		if (eid > 0 && !byId.has(eid) && !missingIds.includes(eid)) missingIds.push(eid);
	}
	if (missingIds.length) {
		const extras = await all<DecisionRow>(db, `${DECISION_SELECT} WHERE d.id IN (${missingIds.map(() => '?').join(', ')})`, ...missingIds).catch(() => []);
		for (const d of extras) if (canSeeDecision(v, d)) byId.set(d.id, d);
	}
	const ids = [...byId.keys()];
	if (!ids.length) return {};
	const allVotes = await all<DecisionVoteRow>(
		db,
		`SELECT dv.id, dv.decision_id, dv.member_id, m.name AS member_name, dv.vote, dv.reason, dv.voted_at
		 FROM club_decision_votes dv JOIN members m ON m.id = dv.member_id
		 WHERE dv.decision_id IN (${ids.map(() => '?').join(', ')})
		 ORDER BY CASE dv.vote WHEN 'disagree' THEN 0 WHEN 'tweak' THEN 1 ELSE 2 END, dv.voted_at ASC`,
		...ids
	).catch(() => []);
	const votesByDec = new Map<number, DecisionVoteRow[]>();
	for (const row of allVotes) (votesByDec.get(row.decision_id) ?? votesByDec.set(row.decision_id, []).get(row.decision_id)!).push(row);
	const out: Record<number, LiveDecisionBlock> = {};
	const pres = isPresident(v);
	for (const d of byId.values()) {
		const votes = votesByDec.get(d.id) ?? [];
		const mine = votes.find((r) => r.member_id === v.id) ?? null;
		out[d.id] = {
			id: d.id, title: d.title, rule: d.rule, scope: d.scope, teamId: d.team_id, scopeLabel: scopeLabel(d),
			status: d.status, decidedHow: d.decided_how, ownerName: d.owner_name ?? '',
			stats: computeVoteStats(votes), myVote: mine ? { vote: mine.vote, reason: mine.reason } : null,
			votes: votes.map((r) => ({ id: r.id, memberId: r.member_id, name: r.member_name, vote: r.vote, reason: r.reason })),
			canVote: canVoteOnDecision(v, d) && d.status === 'proposed',
			canManage: canManageDecision(v, d), isPresident: pres
		};
	}
	return out;
}

export type ParsedSummaryDecision = { linkedId: number | null; text: string };

/** Extracts every `Decision: ...` blockquote (HTML or Markdown) from a meeting summary. */
export function extractSummaryDecisions(raw: string): ParsedSummaryDecision[] {
	const src = raw.trim();
	if (!src) return [];
	const out: ParsedSummaryDecision[] = [];
	const decodeEnt = (s: string) =>
		s.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&#x27;/gi, "'");
	if (/<blockquote\b/i.test(src)) {
		for (const m of src.matchAll(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi)) {
			const inner = m[1] ?? '';
			const linkMatch = inner.match(/href="\/decisions\/(\d+)"/i);
			const plain = decodeEnt(inner.replace(/<br\s*\/?>/gi, ' ').replace(/<\/p>\s*<p[^>]*>/gi, ' ').replace(/<[^>]+>/g, ''))
				.replace(/\s+/g, ' ')
				.trim();
			const dec = plain.match(/^decision\s*:\s*(.+)$/i);
			const text = dec?.[1]?.trim().slice(0, 600) ?? '';
			if (text.length >= 4) out.push({ linkedId: linkMatch ? Number(linkMatch[1]) : null, text });
		}
		return out;
	}
	for (const line of src.split(/\r?\n/)) {
		const m = line.match(/^\s*>\s*(.+)$/);
		if (!m) continue;
		const linkMatch = m[1].match(/\(\/decisions\/(\d+)\)/);
		const plain = m[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
		const dec = plain.match(/^decision\s*:\s*(.+)$/i);
		const text = dec?.[1]?.trim().slice(0, 600) ?? '';
		if (text.length >= 4) out.push({ linkedId: linkMatch ? Number(linkMatch[1]) : null, text });
	}
	return out;
}

/** Syncs `Decision:` blocks in a meeting's summary into `club_decisions` without creating duplicates on autosave. */
export async function syncSummaryDecisions(
	db: D1Database,
	v: Viewer,
	meeting: { id: number; date: string; all_leads?: number | boolean; kind?: string; team_id?: number | null; team_kind?: string | null },
	summaryHtml: string,
	zone = 'America/Chicago'
): Promise<void> {
	if (!isExec(v) && v.leadOf.size === 0) return;
	const parsed = extractSummaryDecisions(summaryHtml);
	const existing = await all<{ id: number; title: string; decided_how: string; votes: number }>(
		db,
		`SELECT d.id, d.title, d.decided_how, (SELECT COUNT(*) FROM club_decision_votes dv WHERE dv.decision_id = d.id) AS votes
		 FROM club_decisions d WHERE d.source_meeting_id = ? AND d.status != 'retired' ORDER BY d.id ASC`,
		meeting.id
	).catch(() => []);
	const existingById = new Map(existing.map((r) => [r.id, r]));
	const summaryPool = existing.filter((r) => r.decided_how === 'summary');
	const claimed = new Set<number>();
	const now = nowIso();
	const def = defaultMeetingDecisionTarget(meeting);
	const canManageDef = isPresident(v) || canManageDecision(v, { scope: def.scope, team_id: def.teamId });
	if (!canManageDef) return;

	// First handle blocks explicitly linked to /decisions/<id>.
	const unlinked: ParsedSummaryDecision[] = [];
	for (const item of parsed) {
		if (item.linkedId && existingById.has(item.linkedId)) {
			claimed.add(item.linkedId);
			const cur = existingById.get(item.linkedId)!;
			if (cur.title !== item.text) {
				await run(db, 'UPDATE club_decisions SET title = ?, updated_by = ?, updated_at = ? WHERE id = ?', item.text, v.id, now, cur.id);
			}
		} else {
			unlinked.push(item);
		}
	}

	const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'all', 'our', 'are', 'was', 'were', 'not', 'but', 'can', 'into', 'also', 'each', 'every', 'meeting', 'meetings', 'team', 'teams', 'club']);
	const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
	const words = (n: string) => new Set(n.split(' ').filter((w) => w.length > 2 && !STOP.has(w)));
	const jaccard = (a: string, b: string) => {
		const wa = words(a), wb = words(b);
		if (!wa.size || !wb.size) return 0;
		let shared = 0;
		for (const w of wa) if (wb.has(w)) shared++;
		return shared / (wa.size + wb.size - shared);
	};
	const scoreMatch = (a: string, b: string, strict: boolean) => {
		const na = norm(a), nb = norm(b);
		if (!na || !nb) return 0;
		if (na === nb) return 1000;
		const j = jaccard(na, nb);
		if (strict) return j >= 0.75 ? Math.round(j * 500) : 0;
		if (na.startsWith(nb) || nb.startsWith(na)) return 500 + Math.min(na.length, nb.length);
		return j >= 0.4 ? Math.round(j * 400) : 0;
	};

	const toCreate: string[] = [];
	const remainingPool = () => summaryPool.filter((r) => !claimed.has(r.id));
	// Pass 1: text match against unclaimed summary rows, or near-exact match against non-summary decisions.
	const unmatched: string[] = [];
	for (const item of unlinked) {
		const candidates = existing.filter((r) => !claimed.has(r.id));
		let best: (typeof candidates)[number] | null = null, bestScore = 0;
		for (const c of candidates) {
			const sc = scoreMatch(item.text, c.title, c.decided_how !== 'summary');
			if (sc > bestScore) { bestScore = sc; best = c; }
		}
		if (best && bestScore > 0) {
			claimed.add(best.id);
			if (best.decided_how === 'summary' && best.title !== item.text) {
				await run(db, 'UPDATE club_decisions SET title = ?, updated_by = ?, updated_at = ? WHERE id = ?', item.text, v.id, now, best.id);
			}
		} else {
			unmatched.push(item.text);
		}
	}

	// Pass 2: positional reuse of unclaimed summary rows (handles full rewrite while typing/autosaving).
	for (const text of unmatched) {
		const avail = remainingPool()[0];
		if (avail) {
			claimed.add(avail.id);
			if (avail.title !== text) {
				await run(db, 'UPDATE club_decisions SET title = ?, updated_by = ?, updated_at = ? WHERE id = ?', text, v.id, now, avail.id);
			}
		} else {
			toCreate.push(text);
		}
	}

	for (const text of toCreate) {
		await createDecision(db, v, {
			title: text,
			scope: def.scope,
			teamId: def.teamId,
			status: 'active',
			decidedOn: meeting.date || todayIn(zone),
			decidedHow: 'summary',
			sourceMeetingId: meeting.id
		}, zone);
	}

	// Clean up unvoted summary-only rows whose `Decision:` block was completely deleted from summary.
	for (const leftover of remainingPool()) {
		if (leftover.votes === 0) {
			await run(db, 'DELETE FROM club_decisions WHERE id = ?', leftover.id);
		}
	}
}
