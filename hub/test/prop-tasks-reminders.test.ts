import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forall, makeSqliteD1 } from './_prop.ts';
import { addDays, clubTime, daysBetween, hourIn, isDate, todayIn } from '../src/lib/dates.ts';
import { buildReminderPreview, DEFAULT_TASK_REMINDERS, DEFAULT_TASK_REMINDERS_STR, foldDaily, OVERDUE_AFTER_DAYS, TASK_REMINDER_KEYS } from '../src/lib/tasks.ts';
import { reminderFor, shouldEscalate, timedReminderFor, urgentReminderFor } from '../src/lib/server/reminders.ts';
import { TASK_COUNT, TASK_ON_TEAM } from '../src/lib/server/db.ts';
import { boardTasks } from '../src/lib/server/tasks.ts';

const ZONE = 'America/Chicago';

test('P4.1 3-email smart reminder cadence & preview/runtime parity', async () => {
	await forall('smart-reminder-cadence', { runs: 300 }, (rng) => ({
		createdDay: addDays('2026-01-01', rng.int(0, 350)),
		leadDays: rng.int(-3, 25),
		keys: rng.subset(TASK_REMINDER_KEYS, 0.5)
	}), ({ createdDay, leadDays, keys }) => {
		const due = addDays(createdDay, leadDays);
		// Default cadence strictly <= 2 timed/daily emails (so <= 3 total including assignment email)
		let defCount = 0;
		let lastDef: string | null = null;
		const start = createdDay < addDays(due, -4) ? createdDay : addDays(due, -4);
		const defKinds: string[] = [];
		for (let i = 0; i <= 35; i++) {
			const day = addDays(start, i);
			if (day > addDays(due, 10)) break;
			if (day < createdDay) continue;
			const k = reminderFor(due, lastDef, day, DEFAULT_TASK_REMINDERS_STR, createdDay);
			if (k) {
				defCount++;
				defKinds.push(k);
				lastDef = day;
			}
			// Same-day idempotence
			assert.equal(reminderFor(due, day, day, DEFAULT_TASK_REMINDERS_STR, createdDay), null);
		}
		assert.ok(defCount <= 2, `default reminders fired ${defCount} times: ${defKinds.join(',')}`);
		if (leadDays >= 2) assert.deepEqual(defKinds, ['soon', 'overdue']);
		else if (leadDays === 1) assert.deepEqual(defKinds, ['today', 'overdue']);
		else if (leadDays >= -OVERDUE_AFTER_DAYS) assert.deepEqual(defKinds, ['overdue']);
		else assert.deepEqual(defKinds, []);

		// Empty reminders never fire
		assert.equal(reminderFor(due, null, due, '', createdDay), null);
		assert.equal(reminderFor(due, null, addDays(due, OVERDUE_AFTER_DAYS), '', createdDay), null);

		// Preview agrees with runtime simulation on active reminder count for default keys
		const nowMs = clubTime(createdDay, '08:00', ZONE);
		const prev = buildReminderPreview({ due, reminders: DEFAULT_TASK_REMINDERS, today: createdDay, nowMs, timeZone: ZONE, mode: 'create' });
		const scheduledIds = prev.steps.filter((s) => !s.skipped && s.id !== 'assigned').map((s) => s.id);
		assert.equal(scheduledIds.length, defCount);

		// Ongoing overdue cadence spaces fires by >= 3 days once past day +3
		if (keys.includes('overdue')) {
			let last: string | null = null;
			for (let d = 1; d <= 18; d++) {
				const today = addDays(due, d);
				const k = reminderFor(due, last, today, keys, createdDay);
				if (k) {
					if (last && d > 3) assert.ok(daysBetween(last, today) >= 3);
					last = today;
				}
			}
		}
	});
});

test('P4.2 urgent, timed, escalation, and dates.ts DST invariants', async () => {
	const dstDates = ['2026-03-07', '2026-03-08', '2026-03-09', '2026-10-31', '2026-11-01', '2026-11-02', '2026-06-15', '2026-12-20'];
	await forall('urgent-timed-dst', { runs: 250 }, (rng) => ({
		d: rng.pick(dstDates),
		k: rng.int(-400, 400),
		hour: rng.int(0, 23),
		remindedGapMin: rng.int(0, 200),
		assignedBy: rng.pick([null, 1, 2]),
		assigneeId: 1,
		escalatedOn: rng.bool(0.3) ? '2026-12-01' : null,
		overdueDays: rng.int(-2, 10)
	}), ({ d, k, hour, remindedGapMin, assignedBy, assigneeId, escalatedOn, overdueDays }) => {
		// dates.ts algebraic invariants
		assert.equal(daysBetween(d, addDays(d, k)), k);
		assert.equal(addDays(addDays(d, k), -k), d);
		assert.equal(isDate(d), true);
		assert.equal(isDate('2026-02-29'), false);
		assert.equal(isDate('2024-02-29'), true);
		assert.equal(isDate('2026-04-31'), false);
		// Non-DST-gap hour round-trip through clubTime
		const safeHour = hour === 2 ? 3 : hour;
		const ts = clubTime(d, `${String(safeHour).padStart(2, '0')}:15`, ZONE);
		assert.equal(todayIn(ZONE, new Date(ts)), d);
		assert.equal(hourIn(ZONE, new Date(ts)), safeHour);

		// urgentReminderFor invariants
		const now = new Date(clubTime(d, `${String(safeHour).padStart(2, '0')}:30`, ZONE));
		const remindedAt = new Date(now.getTime() - remindedGapMin * 60_000).toISOString();
		const u = urgentReminderFor({ due_date: d, urgent_until: null, reminded_at: remindedAt }, now, d, safeHour, null);
		if (safeHour >= 1 && safeHour < 8) assert.equal(u, null);
		if (safeHour < 19) assert.equal(u, null);
		if (remindedGapMin < 105) assert.equal(u, null);
		const expired = urgentReminderFor({ due_date: d, urgent_until: now.toISOString(), reminded_at: null }, now, d, 20, null);
		assert.equal(expired, null);

		// timedReminderFor never fires if created at/after slot
		const startTs = clubTime(d, '14:00', ZONE);
		const afterSoon = new Date(startTs - 30 * 60_000);
		assert.equal(timedReminderFor({ date: d, time: '14:00', created_at: afterSoon.toISOString(), reminded_day_for: null, reminded_soon_for: null }, afterSoon, 1, ZONE), null);

		// shouldEscalate invariants
		const esc = shouldEscalate({ due_date: d, escalated_on: escalatedOn, assigned_by: assignedBy, assignee_id: assigneeId }, addDays(d, overdueDays));
		if (assignedBy === null || assignedBy === assigneeId || escalatedOn !== null || overdueDays < 3) assert.equal(esc, false);
		else assert.equal(esc, true);
	});
});

test('P4.3 foldDaily vs TASK_COUNT SQL, TASK_ON_TEAM strict scoping, and delegated boardTasks', async () => {
	const SCHEMA = `
		CREATE TABLE members (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1);
		CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT, kind TEXT);
		CREATE TABLE team_members (team_id INTEGER, member_id INTEGER);
		CREATE TABLE tasks (id INTEGER PRIMARY KEY, title TEXT, assignee_id INTEGER, team_id INTEGER, repeat_days INTEGER, status TEXT, due_date TEXT);
		CREATE TABLE board_tasks (id TEXT PRIMARY KEY, team_id INTEGER, title TEXT, details TEXT DEFAULT '', status TEXT DEFAULT 'open', due_date TEXT DEFAULT '2026-12-20', created_by INTEGER, version INTEGER DEFAULT 1, created_at TEXT DEFAULT '2026-12-01T00:00:00Z');
		CREATE TABLE board_task_people (task_id TEXT, member_id INTEGER);
		CREATE TABLE board_task_subteams (task_id TEXT, subteam_id INTEGER);
		CREATE TABLE board_task_recipients (task_id TEXT, member_id INTEGER);
		CREATE TABLE subteams (id INTEGER PRIMARY KEY, team_id INTEGER, name TEXT, archived INTEGER DEFAULT 0);
		INSERT INTO members VALUES (1,'Alice',1),(2,'Bob',1);
		INSERT INTO teams VALUES (1,'Exec','exec'),(2,'Hardware','project');
		INSERT INTO team_members VALUES (2,1),(2,2);
	`;
	await forall('fold-and-team-scoping', { runs: 45 }, (rng) => ({
		tasks: Array.from({ length: rng.int(1, 14) }, (_, i) => ({
			id: i + 1, title: rng.pick(['Standup', 'Logs', 'Order']), assignee_id: rng.pick([1, 2]),
			team_id: rng.pick([null, 1, 2]), repeat_days: rng.pick([0, 1, 7]), status: 'open',
			due_date: addDays('2026-12-01', rng.int(0, 8))
		})),
		board: Array.from({ length: rng.int(1, 6) }, (_, i) => ({
			id: `b${i}`, team_id: rng.pick([1, 2]), status: rng.pick(['open', 'done', 'dropped']),
			created_by: rng.pick([1, 2]), assignees: rng.subset([1, 2], 0.5)
		}))
	}), async ({ tasks, board }) => {
		const { sql, db } = makeSqliteD1(SCHEMA);
		for (const t of tasks) sql.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?,?)').run(t.id, t.title, t.assignee_id, t.team_id, t.repeat_days, t.status, t.due_date);
		const sorted = [...tasks].sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
		const folded = foldDaily(sorted);
		const sqlCount = (sql.prepare(`SELECT ${TASK_COUNT} AS n FROM tasks t WHERE t.status = 'open'`).get() as { n: number }).n;
		assert.equal(folded.length, sqlCount);
		assert.deepEqual(foldDaily(folded).map((r) => r.id), folded.map((r) => r.id));
		// Exact partition of input IDs
		const covered = folded.flatMap((r) => [r.id, ...(r.also ?? [])]).sort((a, b) => a - b);
		assert.deepEqual(covered, tasks.map((t) => t.id).sort((a, b) => a - b));
		// Commit 6c2c01d: TASK_ON_TEAM NEVER leaks team_id IS NULL tasks onto a team
		const hwRows = sql.prepare(`SELECT id, team_id FROM tasks t WHERE ${TASK_ON_TEAM(1)}`).all(2) as Array<{ id: number; team_id: number | null }>;
		for (const r of hwRows) assert.equal(r.team_id, 2);
		// Commit d23a03d: delegated Waiting on others excludes self-assigned, unassigned, done, and exec team when excludeExec
		for (const b of board) {
			sql.prepare('INSERT INTO board_tasks (id, team_id, title, status, created_by) VALUES (?,?,?,?,?)').run(b.id, b.team_id, b.id, b.status, b.created_by);
			for (const a of b.assignees) {
				sql.prepare('INSERT INTO board_task_people VALUES (?,?)').run(b.id, a);
				sql.prepare('INSERT INTO board_task_recipients VALUES (?,?)').run(b.id, a);
			}
		}
		const waiting = await boardTasks(db, 1, { createdBy: 1, excludeAssignee: 1, assignedOnly: true, status: 'open', excludeExec: true });
		for (const w of waiting) {
			assert.equal(w.status, 'open');
			assert.notEqual(w.team_id, 1);
			assert.equal(w.is_assigned, 1);
			assert.equal(w.is_mine, 0);
		}
	});
});
