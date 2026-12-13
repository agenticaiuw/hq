import { isExec } from './perm.ts';
import type { Member, Viewer } from './types.ts';

export type DecisionScope = 'club' | 'all_leads' | 'exec' | 'team';
export type DecisionStatus = 'proposed' | 'active' | 'rejected' | 'superseded' | 'retired';
export type DecisionVoteChoice = 'agree' | 'tweak' | 'disagree';

export type DecisionVoteRow = {
	id: number;
	decision_id: number;
	member_id: number;
	member_name: string;
	vote: DecisionVoteChoice;
	reason: string;
	voted_at: string;
};

export type DecisionRow = {
	id: number;
	title: string;
	rule: string;
	rationale: string;
	scope: DecisionScope;
	team_id: number | null;
	team_name: string | null;
	team_kind: string | null;
	status: DecisionStatus;
	owner_id: number | null;
	owner_name: string | null;
	decided_on: string;
	review_on: string;
	source_meeting_id: number | null;
	source_meeting_title: string | null;
	source_meeting_date: string | null;
	source_meeting_all_leads?: number | null;
	source_meeting_kind?: string | null;
	source_meeting_team_name?: string | null;
	source_round_id: number | null;
	vote_summary: string;
	decided_how: string;
	replaces_id: number | null;
	replaces_title: string | null;
	superseded_by: number | null;
	superseded_by_title: string | null;
	kb_slug: string;
	created_by: number | null;
	created_by_name: string | null;
	updated_by: number | null;
	created_at: string;
	updated_at: string;
	agree_count?: number;
	tweak_count?: number;
	disagree_count?: number;
};

export type DecisionVoteStats = {
	agree: number;
	tweak: number;
	disagree: number;
	total: number;
	hasMajority: boolean;
	summary: string;
};

export const isPresident = (v: Pick<Member, 'is_owner' | 'title'>) =>
	!!v.is_owner || (/\bpresident\b/i.test(v.title ?? '') && !/\bvice\s+president\b/i.test(v.title ?? ''));

export const normalizeScope = (raw: unknown): DecisionScope => {
	const s = String(raw ?? '').trim().toLowerCase();
	return s === 'all_leads' || s === 'exec' || s === 'team' ? s : 'club';
};

export const normalizeStatus = (raw: unknown): DecisionStatus => {
	const s = String(raw ?? '').trim().toLowerCase();
	return s === 'proposed' || s === 'rejected' || s === 'superseded' || s === 'retired' ? s : 'active';
};

export function normalizeDecisionVote(raw: unknown): DecisionVoteChoice | '' {
	const s = String(raw ?? '').trim().toLowerCase();
	if (s === 'yes' || s === 'agree' || s === 'support' || s === 'approve' || s === 'up') return 'agree';
	if (s === 'refine' || s === 'tweak' || s === 'amend' || s === 'nuance' || s === 'sideways') return 'tweak';
	if (s === 'no' || s === 'disagree' || s === 'oppose' || s === 'object' || s === 'concern' || s === 'down') return 'disagree';
	return '';
}

export const voteLabel = (c: DecisionVoteChoice) => (c === 'agree' ? 'Yes' : c === 'tweak' ? 'Refine' : 'No');

export function formatVoteSummary(summary: string): string {
	if (!summary) return '';
	const legacy = /👍\s*(\d+)\s*·\s*✋\s*(\d+)\s*·\s*👎\s*(\d+)/.exec(summary);
	if (legacy) return `${legacy[1]} Yes · ${legacy[2]} Refine · ${legacy[3]} No`;
	return summary
		.replace(/[👍✋👎]\s*/g, '')
		.replace(/\bSupport\b/g, 'Yes')
		.replace(/\bTweak\b/g, 'Refine')
		.replace(/\bOppose\b/g, 'No');
}

export function computeVoteStats(votes: Pick<DecisionVoteRow, 'vote'>[]): DecisionVoteStats {
	let agree = 0, tweak = 0, disagree = 0;
	for (const v of votes) {
		if (v.vote === 'agree') agree++;
		else if (v.vote === 'tweak') tweak++;
		else if (v.vote === 'disagree') disagree++;
	}
	const total = agree + tweak + disagree;
	return {
		agree,
		tweak,
		disagree,
		total,
		hasMajority: total > 0 && agree > total / 2,
		summary: total > 0 ? `${agree} Yes · ${tweak} Refine · ${disagree} No` : ''
	};
}

export const scopeLabel = (d: Pick<DecisionRow, 'scope' | 'team_name'>) =>
	d.scope === 'club' ? 'Club-wide' : d.scope === 'all_leads' ? 'All Leads' : d.scope === 'exec' ? 'Exec Board' : d.team_name || 'Team';

export type DecisionTargetOption = { value: string; label: string };

export const encodeDecisionTarget = (scope: DecisionScope, teamId?: number | null): string =>
	scope === 'team' && teamId ? `team:${teamId}` : scope === 'team' ? 'club' : scope;

export function decodeDecisionTarget(raw: unknown): { scope: DecisionScope; teamId: number | null } {
	const s = String(raw ?? '').trim().toLowerCase();
	if (s.startsWith('team:')) {
		const tid = Number(s.slice(5));
		return Number.isInteger(tid) && tid > 0 ? { scope: 'team', teamId: tid } : { scope: 'club', teamId: null };
	}
	return { scope: normalizeScope(s), teamId: null };
}

export function decisionTargetOptions(teams: { id: number; name: string; kind: string }[], viewerIsExec: boolean): DecisionTargetOption[] {
	return [
		{ value: 'club', label: 'Club-wide' },
		{ value: 'all_leads', label: 'All Leads' },
		...(viewerIsExec ? [{ value: 'exec', label: 'Exec Board' }] : []),
		...teams.filter((t) => t.kind !== 'exec').map((t) => ({ value: `team:${t.id}`, label: t.name }))
	];
}

export function defaultMeetingDecisionTarget(m: { all_leads?: number | boolean; kind?: string; team_id?: number | null; team_kind?: string | null }): { scope: DecisionScope; teamId: number | null } {
	if (m.all_leads) return { scope: 'all_leads', teamId: null };
	if (m.team_kind === 'exec') return { scope: 'exec', teamId: null };
	if (m.kind !== 'event' && m.team_id) return { scope: 'team', teamId: m.team_id };
	return { scope: 'club', teamId: null };
}

export const statusLabel = (s: DecisionStatus) =>
	s === 'active' ? 'Yes' : s === 'rejected' ? 'No' : s === 'proposed' ? 'Proposed' : s === 'superseded' ? 'Superseded' : 'Retired';

export const decidedHowLabel = (how: string) =>
	({
		majority_vote: 'Majority vote',
		president_decision: 'President',
		president_override: 'Overturned by President',
		president_veto: 'Vetoed by President',
		majority_reject: 'Majority vote',
		president_reject: 'President',
		summary: 'Meeting summary'
	})[how] ?? '';

export const isActiveDecision = (s: DecisionStatus) => s === 'active' || s === 'rejected';

export const isReviewDue = (d: Pick<DecisionRow, 'status' | 'review_on'>, today: string) =>
	isActiveDecision(d.status) && !!d.review_on && d.review_on <= today;

export const isPastDecision = (s: DecisionStatus) => s === 'superseded' || s === 'retired';

export function canSeeDecision(v: Viewer, d: Pick<DecisionRow, 'scope' | 'team_id' | 'team_kind'>): boolean {
	if (isExec(v)) return true;
	if (d.scope === 'exec' || (d.scope === 'team' && d.team_kind === 'exec')) return false;
	return d.scope !== 'all_leads' || v.leadOf.size > 0;
}

export function canVoteOnDecision(v: Viewer, d: Pick<DecisionRow, 'scope' | 'team_id' | 'team_kind'>): boolean {
	if (!canSeeDecision(v, d)) return false;
	if (isExec(v)) return true;
	if (d.scope === 'all_leads' || d.scope === 'club') return v.leadOf.size > 0;
	return d.scope === 'team' && d.team_id !== null && (v.leadOf.has(d.team_id) || v.teamIds.has(d.team_id));
}

export const canManageDecision = (v: Viewer, d: Pick<DecisionRow, 'scope' | 'team_id'>) =>
	isExec(v) || (d.scope === 'team' && d.team_id !== null && v.leadOf.has(d.team_id));

export const canCreateAnyDecision = (v: Viewer) => isExec(v) || v.leadOf.size > 0;
