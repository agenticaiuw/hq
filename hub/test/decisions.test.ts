import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { computeVoteStats, decodeDecisionTarget, defaultMeetingDecisionTarget, encodeDecisionTarget, formatVoteSummary, isPresident, normalizeDecisionVote, voteLabel } from '../src/lib/decisions.ts';
import {
	castDecisionVote,
	confirmDecision,
	createDecision,
	extractSummaryDecisions,
	getDecisionById,
	listDecisionVotes,
	listVisibleDecisions,
	promoteRoundToDecision,
	proposeOrApplyOverturn,
	rejectDecision,
	retireOrVetoDecision,
	syncSummaryDecisions
} from '../src/lib/server/decisions.ts';
import { revealMeetingRound, startMeetingRound, submitRoundEntry } from '../src/lib/server/meetings.ts';
import type { Viewer } from '../src/lib/types.ts';

function makeViewer(opts: Partial<Viewer> & { id: number; name: string }): Viewer {
	return {
		email: `${opts.name.toLowerCase()}@wisc.edu`,
		role: opts.role ?? 'member',
		title: opts.title ?? '',
		discord: '',
		active: 1,
		is_owner: opts.is_owner ?? 0,
		teamIds: opts.teamIds ?? new Set<number>(),
		leadOf: opts.leadOf ?? new Set<number>(),
		business: false,
		...opts
	};
}

function setupDb() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'project', archived INTEGER NOT NULL DEFAULT 0);
		CREATE TABLE meetings (id INTEGER PRIMARY KEY, title TEXT NOT NULL, date TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'meeting', all_leads INTEGER NOT NULL DEFAULT 0, team_id INTEGER);
		INSERT INTO members (id, name) VALUES (1, 'Evan'), (2, 'Joslyn'), (3, 'Arun'), (4, 'Yuliia');
		INSERT INTO teams (id, name, kind) VALUES (1, 'Exec Board', 'exec'), (2, 'Hardware', 'project');
		INSERT INTO meetings (id, title, date, all_leads, team_id) VALUES (86, 'All-Lead Meeting', '2026-12-06', 1, 1);
	`);
	sql.exec(readFileSync('migrations/0090_meeting_live.sql', 'utf8'));
	sql.exec(readFileSync('migrations/0091_decisions.sql', 'utf8'));
	const db = {
		prepare(query: string) {
			let args: unknown[] = [];
			const stmt = {
				bind(...v: unknown[]) {
					args = v;
					return stmt;
				},
				async first<T>() {
					return (sql.prepare(query).get(...(args as never[])) as T | undefined) ?? null;
				},
				async all<T>() {
					return { results: sql.prepare(query).all(...(args as never[])) as T[] };
				},
				async run() {
					const info = sql.prepare(query).run(...(args as never[]));
					return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
				}
			};
			return stmt;
		},
		async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
			const res = [];
			for (const s of stmts) res.push(await s.run());
			return res;
		}
	};
	return db as unknown as D1Database;
}

test('isPresident recognizes site owner and President while excluding Vice President', () => {
	assert.equal(isPresident({ is_owner: 1, title: 'Founder and President' }), true);
	assert.equal(isPresident({ is_owner: 0, title: 'President' }), true);
	assert.equal(isPresident({ is_owner: 0, title: 'Vice President' }), false);
	assert.equal(isPresident({ is_owner: 0, title: 'Hardware Lead' }), false);
});

test('majority vote confirms and overturns decisions while recording who agreed/disagreed and why', async () => {
	const db = setupDb();
	const evan = makeViewer({ id: 1, name: 'Evan', role: 'exec', title: 'Founder and President', is_owner: 1 });
	const joslyn = makeViewer({ id: 2, name: 'Joslyn', role: 'exec', title: 'Vice President' });
	const arun = makeViewer({ id: 3, name: 'Arun', role: 'member', leadOf: new Set([2]), teamIds: new Set([2]) });
	const yuliia = makeViewer({ id: 4, name: 'Yuliia', role: 'member', leadOf: new Set([2]), teamIds: new Set([2]) });

	// Non-president exec proposes a Club-wide decision -> starts Proposed
	const created = await createDecision(db, joslyn, {
		title: 'Post weekly team goals every Sunday',
		rule: 'Every team posts 1 concrete weekly goal by Sunday 7 PM.',
		scope: 'club',
		creatorVoteReason: 'Keeps everyone aligned between Sundays'
	});
	assert.equal(created.status, 'proposed');

	// Empty reasoning is rejected — nobody can just click yes/no without explaining why
	await assert.rejects(() => castDecisionVote(db, arun, created.id, 'disagree', '   '), /reasoning/i);

	// Arun disagrees with a reason -> 1 agree vs 1 disagree (50%, NOT strict majority!)
	await castDecisionVote(db, arun, created.id, 'disagree', 'Sunday 7 PM is too tight');
	await assert.rejects(() => confirmDecision(db, joslyn, created.id), /majority vote/i);

	// Yuliia agrees -> 2/3 (>50% majority!) -> Joslyn can now confirm by majority vote!
	await castDecisionVote(db, yuliia, created.id, 'agree', 'Super helpful for members');
	const confirmed = await confirmDecision(db, joslyn, created.id);
	assert.equal(confirmed.status, 'active');
	assert.equal(confirmed.decided_how, 'majority_vote');

	const votes = await listDecisionVotes(db, created.id);
	assert.equal(votes.length, 3);
	assert.equal(votes[0].member_name, 'Arun');
	assert.equal(votes[0].vote, 'disagree');
	assert.equal(votes[0].reason, 'Sunday 7 PM is too tight');

	// Non-president cannot directly retire an Active decision without an overturn proposal
	await assert.rejects(() => retireOrVetoDecision(db, joslyn, created.id), /President authority/i);

	// Arun proposes an overturn replacement -> requires majority vote to supersede #1
	const overturn = await proposeOrApplyOverturn(db, arun, created.id, {
		title: 'Post weekly team goals by Monday noon',
		rule: 'Every team posts 1 concrete weekly goal by Monday 12 PM.',
		creatorVoteReason: 'Gives teams Sunday night to finalize'
	});
	assert.equal(overturn.status, 'proposed');
	await castDecisionVote(db, yuliia, overturn.newId, 'agree', 'Monday noon works better');
	const newActive = await confirmDecision(db, joslyn, overturn.newId);
	assert.equal(newActive.status, 'active');
	assert.equal(newActive.decided_how, 'majority_vote');

	const oldDecision = await getDecisionById(db, evan, created.id);
	assert.equal(oldDecision?.status, 'superseded');
	assert.equal(oldDecision?.superseded_by, overturn.newId);

	// President holds ultimate authority: can directly overturn/retire an Active decision
	const retiredByPres = await retireOrVetoDecision(db, evan, overturn.newId, 'Testing new cadence');
	assert.equal(retiredByPres.status, 'retired');
	assert.equal(retiredByPres.decided_how, 'president_override');
});

test('promoting a revealed meeting Quick Vote copies every member vote & reason and auto-activates on majority', async () => {
	const db = setupDb();
	const evan = makeViewer({ id: 1, name: 'Evan', role: 'exec', title: 'Founder and President', is_owner: 1 });
	const roundId = await startMeetingRound(db, 86, 1, 'vote', 'Feature branches + team-lead PR review for Hive');
	await submitRoundEntry(db, 86, roundId, 1, 'up', 'Keeps main green');
	await submitRoundEntry(db, 86, roundId, 2, 'up', 'Clear review ownership');
	await submitRoundEntry(db, 86, roundId, 3, 'sideways', 'Need CI lint check too');
	await revealMeetingRound(db, 86, roundId);

	const promoted = await promoteRoundToDecision(db, evan, 86, roundId);
	assert.equal(promoted.status, 'active');
	assert.equal(promoted.hasMajority, true);
	assert.equal(promoted.voteSummary, '2 Yes · 1 Refine · 0 No');

	const votes = await listDecisionVotes(db, promoted.id);
	assert.equal(votes.length, 3);
	const stats = computeVoteStats(votes);
	assert.equal(stats.agree, 2);
	assert.equal(stats.tweak, 1);
	assert.equal(votes.find((v) => v.member_name === 'Arun')?.reason, 'Need CI lint check too');
});

test('vote normalization, labels, and legacy summary formatting use Yes / Refine / No', () => {
	assert.equal(normalizeDecisionVote('yes'), 'agree');
	assert.equal(normalizeDecisionVote('support'), 'agree');
	assert.equal(normalizeDecisionVote('refine'), 'tweak');
	assert.equal(normalizeDecisionVote('no'), 'disagree');
	assert.equal(normalizeDecisionVote('oppose'), 'disagree');
	assert.equal(voteLabel('agree'), 'Yes');
	assert.equal(voteLabel('tweak'), 'Refine');
	assert.equal(voteLabel('disagree'), 'No');
	assert.equal(formatVoteSummary('👍 3 · ✋ 1 · 👎 2'), '3 Yes · 1 Refine · 2 No');
	assert.equal(formatVoteSummary('3 Support · 1 Refine · 2 Oppose'), '3 Yes · 1 Refine · 2 No');
	assert.equal(formatVoteSummary('3 Yes · 1 Refine · 2 No'), '3 Yes · 1 Refine · 2 No');
});

test('decided No decisions remain in Active decisions, not Past', async () => {
	const db = setupDb();
	const evan = makeViewer({ id: 1, name: 'Evan', role: 'exec', title: 'Founder and President', is_owner: 1 });
	const joslyn = makeViewer({ id: 2, name: 'Joslyn', role: 'exec', title: 'Vice President' });
	const arun = makeViewer({ id: 3, name: 'Arun', role: 'member', leadOf: new Set([2]), teamIds: new Set([2]) });

	const d1 = await createDecision(db, joslyn, { title: 'Meet at 7 AM?', rule: '', scope: 'club' });
	await assert.rejects(() => rejectDecision(db, arun, d1.id), /permission/i);
	await castDecisionVote(db, arun, d1.id, 'no', 'Way too early');
	const rejected = await rejectDecision(db, joslyn, d1.id);
	assert.equal(rejected.status, 'rejected');

	const activeList = await listVisibleDecisions(db, evan, { status: 'active' });
	assert.ok(activeList.some((d) => d.id === d1.id), 'No decision should appear in Active');
	const pastList = await listVisibleDecisions(db, evan, { status: 'past' });
	assert.ok(!pastList.some((d) => d.id === d1.id), 'No decision should not appear in Past');

	const d2 = await createDecision(db, joslyn, { title: 'Another proposal', rule: 'Rule', scope: 'club' });
	const vetoed = await rejectDecision(db, evan, d2.id);
	assert.equal(vetoed.status, 'rejected');
	assert.equal(vetoed.decided_how, 'president_reject');
});

test('decision target encoding/decoding and meeting defaults assign All-Lead meetings to All Leads', () => {
	assert.deepEqual(defaultMeetingDecisionTarget({ all_leads: 1, team_id: 1, team_kind: 'exec' }), { scope: 'all_leads', teamId: null });
	assert.deepEqual(defaultMeetingDecisionTarget({ all_leads: 0, team_id: 1, team_kind: 'exec' }), { scope: 'exec', teamId: null });
	assert.deepEqual(defaultMeetingDecisionTarget({ all_leads: 0, team_id: 2, team_kind: 'project', kind: 'meeting' }), { scope: 'team', teamId: 2 });
	assert.deepEqual(defaultMeetingDecisionTarget({ all_leads: 0, team_id: 1, kind: 'event' }), { scope: 'club', teamId: null });

	assert.equal(encodeDecisionTarget('all_leads', null), 'all_leads');
	assert.equal(encodeDecisionTarget('team', 2), 'team:2');
	assert.deepEqual(decodeDecisionTarget('all_leads'), { scope: 'all_leads', teamId: null });
	assert.deepEqual(decodeDecisionTarget('team:2'), { scope: 'team', teamId: 2 });
	assert.deepEqual(decodeDecisionTarget('exec'), { scope: 'exec', teamId: null });
});

test('extractSummaryDecisions and syncSummaryDecisions sync Decision blockquotes without duplicating or colliding with voted decisions', async () => {
	const db = setupDb();
	const evan = makeViewer({ id: 1, name: 'Evan', role: 'exec', title: 'Founder and President', is_owner: 1 });
	const meeting = { id: 86, date: '2026-12-06', all_leads: 1, kind: 'meeting', team_id: 1, team_kind: 'exec' };

	// Seed existing live-voted decisions on the same meeting that share words like "team", "meetings", "club", "online".
	await createDecision(db, evan, {
		title: 'Should we have timelines for each team and also for the entire club?',
		scope: 'club',
		status: 'active',
		decidedHow: 'majority_vote',
		sourceMeetingId: 86
	});
	await createDecision(db, evan, {
		title: 'Continue team meetings starting on Dec 20th, we can have online meetings (optional) at the same time.',
		scope: 'club',
		status: 'active',
		decidedHow: 'majority_vote',
		sourceMeetingId: 86
	});

	const longDecision =
		'All-lead meetings will be changed into a much more efficient format: prepared agenda items and timer during the meeting, make official decisions and assign tasks during meeting, parallel written inputs for making decisions and discussions, leaving 30 minutes for small group discussions (2-3 people) after the roundtable meeting';
	const summaryHtml = `
		<p><strong>All-Lead Meeting Summary (12/6)</strong></p>
		<blockquote><p><strong>Decision:</strong> Every all-lead meeting starts with written updates shared with the entire club every Sunday.</p></blockquote>
		<blockquote><p><strong>Decision:</strong> ${longDecision}</p></blockquote>
		<blockquote><p><strong>Decision:</strong> We&#39;ll use our built-in video conferencing for all online meetings</p></blockquote>
	`;

	const extracted = extractSummaryDecisions(summaryHtml);
	assert.equal(extracted.length, 3);
	assert.equal(extracted[1].text, longDecision);
	assert.equal(extracted[2].text, "We'll use our built-in video conferencing for all online meetings");

	await syncSummaryDecisions(db, evan, meeting, summaryHtml);
	let all86 = await listVisibleDecisions(db, evan, { status: 'all', meetingId: 86 });
	assert.equal(all86.length, 5, 'Should keep 2 voted decisions and add all 3 distinct summary decisions');
	const synced = all86.filter((d) => d.decided_how === 'summary');
	assert.equal(synced.length, 3);
	assert.ok(synced.every((d) => d.scope === 'all_leads' && d.status === 'active' && d.decided_on === '2026-12-06'));
	assert.ok(synced.some((d) => d.title === longDecision));

	// Simulate autosave edit of one decision — updates in place with zero duplicates.
	const editedHtml = summaryHtml.replace(
		'built-in video conferencing for all online meetings',
		'built-in video conferencing for all winter online meetings'
	);
	await syncSummaryDecisions(db, evan, meeting, editedHtml);
	all86 = await listVisibleDecisions(db, evan, { status: 'all', meetingId: 86 });
	assert.equal(all86.length, 5);
	assert.ok(all86.some((d) => d.title === "We'll use our built-in video conferencing for all winter online meetings"));

	// Removing one unvoted summary blockquote deletes that summary row without touching voted decisions.
	const trimmedHtml = `<blockquote><p><strong>Decision:</strong> Every all-lead meeting starts with written updates shared with the entire club every Sunday.</p></blockquote>`;
	await syncSummaryDecisions(db, evan, meeting, trimmedHtml);
	all86 = await listVisibleDecisions(db, evan, { status: 'all', meetingId: 86 });
	assert.equal(all86.length, 3, '2 voted decisions + 1 remaining summary decision');
});
