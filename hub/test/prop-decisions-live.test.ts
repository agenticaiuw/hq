import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { forall, makeSqliteD1 } from './_prop.ts';
import { canManageDecision, canVoteOnDecision, computeVoteStats, decodeDecisionTarget, encodeDecisionTarget, formatVoteSummary, isPresident } from '../src/lib/decisions.ts';
import {
	castDecisionVote, confirmDecision, createDecision, getDecisionById, listDecisionVotes,
	listVisibleDecisions, proposeOrApplyOverturn, rejectDecision, retireOrVetoDecision, syncSummaryDecisions
} from '../src/lib/server/decisions.ts';
import { clubNow, createEmbeddedAsk, getMeetingLiveSnapshot, mayCheckIn, meetingTiming, notOver, reopenMeetingRound, revealMeetingRound, startMeetingRound, submitRoundEntry, toggleRoundEntryUpvote } from '../src/lib/server/meetings.ts';
import { qualifiedMeetingTitle, stripTeamPrefix, titleMentionsTeam } from '../src/lib/meetings.ts';
import type { Viewer } from '../src/lib/types.ts';

const SCHEMA = `
	CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
	CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'project', archived INTEGER NOT NULL DEFAULT 0);
	CREATE TABLE meetings (id INTEGER PRIMARY KEY, title TEXT NOT NULL, date TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'meeting', all_leads INTEGER NOT NULL DEFAULT 0, team_id INTEGER);
	INSERT INTO members (id, name) VALUES (1,'President'),(2,'VP'),(3,'Exec'),(4,'Lead2'),(5,'Mem2'),(6,'Out3');
	INSERT INTO teams (id, name, kind) VALUES (1,'Exec Board','exec'),(2,'Hardware','project'),(3,'Cloud','project');
	INSERT INTO meetings (id, title, date, all_leads, team_id) VALUES (10,'All-Lead','2026-12-06',1,1);
` + readFileSync('migrations/0090_meeting_live.sql', 'utf8') + readFileSync('migrations/0091_decisions.sql', 'utf8');

const mkActor = (id: number, name: string, extra: Partial<Viewer>): Viewer => ({
	id, name, email: `${name.toLowerCase()}@example.edu`, role: 'member', title: '', discord: '', active: 1,
	is_owner: 0, teamIds: new Set(), leadOf: new Set(), business: false, ...extra
});
const ACTORS: Viewer[] = [
	mkActor(1, 'President', { role: 'exec', is_owner: 1, title: 'Founder, President', teamIds: new Set([1, 2]) }),
	mkActor(2, 'VP', { role: 'exec', title: 'Vice President', teamIds: new Set([1, 2]) }),
	mkActor(3, 'Exec', { role: 'exec', title: 'Treasurer', teamIds: new Set([1, 2]) }),
	mkActor(4, 'Lead2', { role: 'member', teamIds: new Set([2]), leadOf: new Set([2]) }),
	mkActor(5, 'Mem2', { role: 'member', teamIds: new Set([2]) }),
	mkActor(6, 'Out3', { role: 'member', teamIds: new Set([3]) })
];

test('P3.1 decision governance state machine across 6 roles', async () => {
	assert.equal(isPresident(ACTORS[0]), true);
	assert.equal(isPresident(ACTORS[1]), false);
	await forall('decision-state-machine', { runs: 35 }, (rng) => Array.from({ length: 16 }, () => ({
		op: rng.pick(['create', 'vote', 'blankVote', 'confirm', 'reject', 'retire', 'overturn'] as const),
		actorIdx: rng.int(0, ACTORS.length - 1),
		choice: rng.pick(['agree', 'tweak', 'disagree'] as const),
		scope: rng.pick(['club', 'all_leads', 'exec', 'team'] as const),
		teamId: rng.pick([null, 1, 2, 3]),
		targetIdx: rng.int(0, 3)
	})), async (steps) => {
		const { db } = makeSqliteD1(SCHEMA);
		const ids: number[] = [];
		for (const s of steps) {
			const actor = ACTORS[s.actorIdx];
			const dId = ids.length ? ids[s.targetIdx % ids.length] : null;
			if (s.op === 'create' || !dId) {
				const teamId = s.scope === 'team' ? s.teamId ?? 2 : null;
				const allowed = actor.role === 'exec' || (actor.leadOf.size > 0 && s.scope !== 'exec' && (s.scope !== 'team' || (teamId !== null && actor.leadOf.has(teamId))));
				try {
					const created = await createDecision(db, actor, { title: `Rule ${ids.length}`, scope: s.scope, teamId });
					assert.equal(allowed, true);
					ids.push(created.id);
				} catch { assert.equal(allowed, false); }
				continue;
			}
			const before = await getDecisionById(db, ACTORS[0], dId);
			if (!before) continue;
			if (s.op === 'blankVote') {
				await assert.rejects(() => castDecisionVote(db, actor, dId, s.choice, '   '));
			} else if (s.op === 'vote') {
				const canVote = before.status === 'proposed' && canVoteOnDecision(actor, before);
				try {
					const stats = await castDecisionVote(db, actor, dId, s.choice, 'Clear reasoning');
					assert.equal(canVote, true);
					assert.doesNotMatch(stats.summary, /[👍✋👎]|Support|Oppose|Tweak/);
				} catch { assert.equal(canVote, false); }
			} else if (s.op === 'confirm') {
				const stats = computeVoteStats(await listDecisionVotes(db, dId));
				const ok = before.status === 'proposed' && (isPresident(actor) || (canManageDecision(actor, before) && stats.hasMajority));
				try { await confirmDecision(db, actor, dId); assert.equal(ok, true); } catch { assert.equal(ok, false); }
			} else if (s.op === 'reject') {
				if (!isPresident(actor) && before.status === 'active') await assert.rejects(() => rejectDecision(db, actor, dId));
				else { try { await rejectDecision(db, actor, dId); } catch {} }
			} else if (s.op === 'retire') {
				if (!isPresident(actor) && (before.status === 'active' || before.status === 'rejected')) await assert.rejects(() => retireOrVetoDecision(db, actor, dId, 'nope'));
				else { try { await retireOrVetoDecision(db, actor, dId, 'clean'); } catch {} }
			} else if (s.op === 'overturn' && before.status === 'active') {
				try {
					const res = await proposeOrApplyOverturn(db, actor, dId, { title: `Overturn ${dId}`, scope: 'club', teamId: null });
					const created = (await getDecisionById(db, ACTORS[0], res.newId))!;
					if (res.status === 'active') {
						assert.equal(isPresident(actor), true);
						assert.equal((await getDecisionById(db, ACTORS[0], dId))?.status, 'superseded');
					} else {
						assert.equal(created.scope, before.scope);
						assert.equal(created.team_id, before.team_id);
						ids.push(res.newId);
					}
				} catch {}
			}
			for (const d of await listVisibleDecisions(db, ACTORS[0], { status: 'active' })) assert.ok(d.status === 'active' || d.status === 'rejected');
			for (const d of await listVisibleDecisions(db, ACTORS[0], { status: 'past' })) assert.ok(d.status === 'superseded' || d.status === 'retired');
		}
	});
});

test('P3.2 target encoding, vote summary normalization, and syncSummaryDecisions idempotence', async () => {
	await forall('target-and-summary', { runs: 250 }, (rng) => ({
		scope: rng.pick(['club', 'all_leads', 'exec', 'team'] as const),
		teamId: rng.pick([null, 0, -1, 1, 2, 42]),
		raw: rng.pick(['👍 3 Support · ✋ 1 Tweak · 👎 2 Oppose', '2 Yes · 1 Refine · 0 No', 'Confirmed by majority'])
	}), ({ scope, teamId, raw }) => {
		const dec = decodeDecisionTarget(encodeDecisionTarget(scope, teamId));
		assert.deepEqual(dec, scope === 'team' && teamId && teamId > 0 ? { scope: 'team', teamId } : { scope: scope === 'team' ? 'club' : scope, teamId: null });
		const norm = formatVoteSummary(raw);
		assert.equal(formatVoteSummary(norm), norm);
		assert.doesNotMatch(norm, /[👍✋👎]|Support|Oppose|Tweak/);
	});
	await forall('sync-summary-idempotence', { runs: 25 }, (rng) => Array.from({ length: rng.int(1, 5) }, (_, i) => `Ship milestone alpha-${i}-${rng.int(10, 99)}`), async (lines) => {
		const { db } = makeSqliteD1(SCHEMA);
		const voted = await createDecision(db, ACTORS[0], { title: 'Voted baseline rule', scope: 'all_leads', sourceMeetingId: 10 });
		await confirmDecision(db, ACTORS[0], voted.id);
		const html = lines.map((l) => `<blockquote><p><strong>Decision:</strong> ${l}</p></blockquote>`).join('');
		const m = { id: 10, title: 'All-Lead', date: '2026-12-06', all_leads: 1, team_id: 1, team_kind: 'exec' as const };
		await syncSummaryDecisions(db, ACTORS[0], m, html);
		const r1 = await listVisibleDecisions(db, ACTORS[0], { status: 'all' });
		await syncSummaryDecisions(db, ACTORS[0], m, html);
		const r2 = await listVisibleDecisions(db, ACTORS[0], { status: 'all' });
		assert.deepEqual(r2.map((r) => [r.id, r.title]), r1.map((r) => [r.id, r.title]));
		await syncSummaryDecisions(db, ACTORS[0], m, '<p>Notes only</p>');
		assert.ok((await getDecisionById(db, ACTORS[0], voted.id)) !== null);
	});
});

test('P3.3 blind round zero-leakage, embedded ask isolation, and meeting time/title invariants', async () => {
	await forall('blind-rounds', { runs: 25 }, (rng) => ({
		kind: rng.pick(['vote', 'input'] as const),
		voters: rng.subset(ACTORS, 0.7),
		choices: ACTORS.map(() => rng.pick(['up', 'sideways', 'down'] as const))
	}), async ({ kind, voters, choices }) => {
		const { db } = makeSqliteD1(SCHEMA);
		const active = await startMeetingRound(db, 10, 1, kind, 'Main prompt');
		const embedded = await createEmbeddedAsk(db, 10, 1, 'Inline question');
		for (let i = 0; i < voters.length; i++) await submitRoundEntry(db, 10, active, voters[i].id, kind === 'vote' ? choices[i] : '', `Note ${i}`);
		for (const viewer of ACTORS) {
			const st = await getMeetingLiveSnapshot(db, 10, viewer.id, viewer.role === 'exec');
			assert.equal(st.activeRound?.id, active);
			assert.equal(st.activeRound?.revealed, false);
			assert.equal(st.activeRound?.entries.length, 0);
			assert.equal(st.activeRound?.counts, undefined);
			assert.equal(st.activeRound?.submittedCount, voters.length);
			assert.equal(Boolean(st.activeRound?.myEntry), voters.some((x) => x.id === viewer.id));
		}
		await revealMeetingRound(db, 10, active);
		const rev = (await getMeetingLiveSnapshot(db, 10, 1, true)).activeRound!;
		assert.equal(rev.entries.length, voters.length);
		if (kind === 'input' && rev.entries.length > 0) {
			await toggleRoundEntryUpvote(db, 10, rev.entries[0].id, 1);
			await toggleRoundEntryUpvote(db, 10, rev.entries[0].id, 1);
			assert.equal((await getMeetingLiveSnapshot(db, 10, 1, true)).activeRound!.entries.find((e) => e.id === rev.entries[0].id)!.upvotes, 0);
		}
		await reopenMeetingRound(db, 10, embedded);
		assert.equal((await getMeetingLiveSnapshot(db, 10, 1, true)).activeRound?.id, active);
	});
	await forall('meeting-time-and-titles', { runs: 200 }, (rng) => ({
		date: `2026-${String(rng.pick([3, 6, 11])).padStart(2, '0')}-${String(rng.int(1, 28)).padStart(2, '0')}`,
		h: rng.int(8, 21), nowH: rng.int(6, 23), team: rng.pick(['Hardware', 'Cloud', 'Research', 'Exec Board']),
		rawTitle: rng.pick(['Weekly Meeting', 'Hardware Sync', 'Hardware: PCB Review', 'Design Crit']),
		allLeads: rng.bool(0.25) ? 1 : 0, kind: rng.pick(['meeting', 'event'] as const),
		listed: rng.bool(), selfReport: rng.pick([null, 0, 1] as const)
	}), ({ date, h, nowH, team, rawTitle, allLeads, kind, listed, selfReport }) => {
		const time = `${String(h).padStart(2, '0')}:00`, end_time = `${String(h + 1).padStart(2, '0')}:00`;
		const nowDate = new Date(`${date}T${String(nowH).padStart(2, '0')}:30:00Z`);
		const timing = meetingTiming({ date, time, end_time }, 'UTC', nowDate);
		const nowParts = clubNow('UTC', nowDate);
		const { sql } = makeSqliteD1(`CREATE TABLE m (date TEXT, time TEXT, end_time TEXT); INSERT INTO m VALUES ('${date}','${time}','${end_time}');`);
		assert.equal(Boolean(sql.prepare(`SELECT 1 AS ok FROM m WHERE ${notOver('m', '?1', '?2')}`).get(nowParts.date, nowParts.time)), !timing.ended);
		const mark = selfReport === null ? null : { status: 'present' as const, self_report: selfReport };
		const canIn = mayCheckIn({ kind, date, time, end_time }, 'UTC', mark, nowDate);
		if (!(timing.started && !timing.ended) || (mark && mark.self_report !== 1)) assert.equal(canIn, false);
		assert.equal(titleMentionsTeam(qualifiedMeetingTitle(rawTitle, team, Boolean(allLeads)), team, Boolean(allLeads)), true);
		assert.ok(stripTeamPrefix(rawTitle, team).length > 0);
	});
});
