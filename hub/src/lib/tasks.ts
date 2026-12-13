import { addDays, clubTime, daysBetween, formatDate, formatTime, isDate, isTime, todayIn } from './dates.ts';

export const BOARD_STATUSES = [['open', 'To do'], ['done', 'Done'], ['dropped', 'Dropped']] as const;
export type BoardStatus = 'open' | 'in_progress' | 'done' | 'dropped';
export type BoardTask = {
	id: string; team_id: number; team_name: string; team_kind: 'project' | 'exec'; created_by: number; title: string; details: string;
	due_date: string; status: BoardStatus; version: number; people: string; subteams: string; responsible_people: string | null; is_assigned: number; is_mine: number;
};
export const boardTaskHref = (id: string) => `/board-tasks/${id}`;
export const individualStage = (task: { status: 'open' | 'done' | 'dropped'; board_in_progress?: number | null }): BoardStatus => task.status;

export const URGENT_LABEL = 'Urgent: extra reminders every 2 hours from its due time, or from 7 PM that day if it has no time';
export const TASK_REPEATS: [string, string][] = [['0', 'Doesn’t repeat'], ['1', 'Daily'], ['7', 'Weekly'], ['14', 'Every 2 weeks']];
const repeatLabel = (days: number) => (days === 1 ? 'Every day' : days === 14 ? 'Every 2 weeks' : 'Every week');
export const repeatText = (t: { repeat_days: number; repeat_until: string | null }, today: string) =>
	`${repeatLabel(t.repeat_days)}${t.repeat_until ? `, until ${formatDate(t.repeat_until, today)}` : ''}`;

export const ACTIVITY_VERB: Record<string, string> = {
	created: 'created this task', comment: 'commented', reminded: 'sent a reminder', done: 'marked it done', reopened: 'reopened it',
	dropped: 'dropped it', edited: 'edited it', due_changed: 'changed the due date', reassigned: 'reassigned it', progress: 'moved it to In progress', unassigned: 'took someone off it'
};

type Foldable = { id: number; status: string; repeat_days: number; title: string; assignee_id: number; team_id: number | null; due_date: string; also?: number[] };
export const dailyKey = (t: Pick<Foldable, 'title' | 'assignee_id' | 'team_id'>) => `${t.assignee_id}|${t.team_id ?? ''}|${t.title}`;

export function foldDaily<T extends Foldable>(tasks: T[]): (T & { also?: number[] })[] {
	const days = new Map<string, T[]>();
	for (const t of tasks) if (t.repeat_days === 1 && t.status === 'open') (days.get(dailyKey(t)) ?? days.set(dailyKey(t), []).get(dailyKey(t))!).push(t);
	const out: (T & { also?: number[] })[] = [];
	for (const t of tasks) {
		const copies = t.repeat_days === 1 && t.status === 'open' ? days.get(dailyKey(t))! : [t];
		if (copies.length < 2) { out.push(t); continue; }
		const oldest = copies.reduce((a, b) => (b.due_date < a.due_date ? b : a));
		if (t === oldest) out.push({ ...t, also: copies.filter((c) => c !== t).map((c) => c.id) });
	}
	return out;
}

export type TaskReminderKey = 'assigned' | 'before' | 'due' | 'after' | 'overdue';
export const OVERDUE_AFTER_DAYS = 2;
export const TASK_REMINDER_KEYS: readonly TaskReminderKey[] = ['assigned', 'before', 'due', 'after', 'overdue'];
export const TASK_REMINDER_OPTIONS: readonly { key: TaskReminderKey; label: string }[] = [
	{ key: 'assigned', label: 'When assigned' }, { key: 'before', label: 'Before due' }, { key: 'due', label: 'Day of' },
	{ key: 'after', label: '2 days after' }, { key: 'overdue', label: 'Keep reminding after' }
];
export const DEFAULT_TASK_REMINDERS: readonly TaskReminderKey[] = ['assigned', 'before', 'after'];
export const DEFAULT_TASK_REMINDERS_STR = DEFAULT_TASK_REMINDERS.join(',');
const VALID_KEYS = new Set<string>(TASK_REMINDER_KEYS);

export function parseReminders(value?: string | readonly TaskReminderKey[] | null): Set<TaskReminderKey> {
	if (value == null) return new Set(DEFAULT_TASK_REMINDERS);
	const out = new Set<TaskReminderKey>();
	for (const item of typeof value === 'string' ? value.split(',') : value) {
		const k = item.trim();
		if (VALID_KEYS.has(k)) out.add(k as TaskReminderKey);
	}
	return out;
}

export function serializeReminders(keys: Iterable<string>): string {
	const set = new Set(Array.from(keys, (k) => k.trim()).filter((k) => VALID_KEYS.has(k)));
	return TASK_REMINDER_KEYS.filter((k) => set.has(k)).join(',');
}

export const hasReminder = (value: string | readonly TaskReminderKey[] | null | undefined, key: TaskReminderKey) => parseReminders(value).has(key);

export function formatReminderSummary(value?: string | null, urgent?: number | boolean): string {
	const e = parseReminders(value);
	const parts = [
		e.has('assigned') && 'When assigned',
		e.has('before') && 'Before due',
		e.has('due') && 'Day of',
		e.has('overdue') ? 'Daily for 3 days after, then every 3 days' : e.has('after') && '2 days after',
		urgent && 'Urgent (every 2h once due)'
	].filter(Boolean) as string[];
	return parts.length ? parts.join(' · ') : 'No automatic emails';
}

export type ReminderPreviewStep = { id: string; when: string; label: string; detail: string; tone: 'now' | 'before' | 'due' | 'after' | 'urgent'; skipped?: string };
export type ReminderPreview = { steps: ReminderPreviewStep[]; activeCount: number; ongoing: boolean };

const fmtClub = (ms: number, today: string, timeZone: string) =>
	`${formatDate(todayIn(timeZone, new Date(ms)), today)}, ${new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(ms))}`;

export function buildReminderPreview(opts: { due: string; dueTime?: string; reminders: Iterable<TaskReminderKey>; urgent?: boolean; today: string; nowMs: number; timeZone: string; mode: 'create' | 'edit' }): ReminderPreview {
	const enabled = new Set<TaskReminderKey>(opts.reminders);
	const steps: ReminderPreviewStep[] = [];
	const timed = isTime(opts.dueTime), validDue = isDate(opts.due);
	const dueAt = validDue && timed ? clubTime(opts.due, opts.dueTime!, opts.timeZone) : null;
	const skippedMsg = 'Already passed — won’t send';

	if (enabled.has('assigned')) {
		steps.push({ id: 'assigned', when: opts.mode === 'create' ? 'Right away' : 'When added', label: 'Assignment email', detail: opts.mode === 'create' ? 'Sent as soon as you create this task' : 'Sent to anyone newly added', tone: 'now' });
	}
	if (validDue) {
		const addDaySlot = (id: string, day: string, label: string, detail: string, tone: ReminderPreviewStep['tone'], skipped?: string) => {
			const ts = clubTime(day, '09:00', opts.timeZone);
			steps.push({ id, when: `${formatDate(day, opts.today)}, 9:00 AM`, label, detail, tone, skipped: skipped ?? (day < opts.today || (day === opts.today && opts.nowMs >= ts) ? skippedMsg : undefined) });
		};
		const leadDays = opts.mode === 'create' ? daysBetween(opts.today, opts.due) : null;
		const useSmartDue = enabled.has('before') && !enabled.has('due') && leadDays === 1;
		const skipSameDay = enabled.has('before') && !enabled.has('due') && leadDays !== null && leadDays <= 0;
		if (enabled.has('before') && !useSmartDue && !skipSameDay) {
			if (dueAt !== null) {
				const ts = dueAt - 24 * 3_600_000;
				steps.push({ id: 'before', when: fmtClub(ts, opts.today, opts.timeZone), label: 'Day-before reminder', detail: '24 hours before due, if still open', tone: 'before', skipped: ts <= opts.nowMs ? skippedMsg : undefined });
			} else addDaySlot('before', addDays(opts.due, -1), 'Day-before reminder', 'If still open', 'before');
		}
		if (enabled.has('due') || useSmartDue) {
			const detail = useSmartDue ? 'Day-before skipped (due tomorrow)' : dueAt !== null ? '4 hours before due, if still open' : 'If still open';
			if (dueAt !== null) {
				const ts = dueAt - 4 * 3_600_000;
				steps.push({ id: 'due', when: fmtClub(ts, opts.today, opts.timeZone), label: 'Due-day reminder', detail, tone: 'due', skipped: ts <= opts.nowMs ? skippedMsg : undefined });
			} else addDaySlot('due', opts.due, 'Due-day reminder', detail, 'due');
		}
		if (opts.urgent) {
			steps.push({ id: 'urgent', when: timed ? `${formatDate(opts.due, opts.today)}, from ${formatTime(opts.dueTime!)}` : `${formatDate(opts.due, opts.today)}, from 7:00 PM`, label: 'Urgent reminders', detail: 'Every 2 hours while open (quiet 1:00–8:00 AM)', tone: 'urgent' });
		}
		if (enabled.has('overdue')) {
			steps.push({ id: 'overdue', when: `${formatDate(addDays(opts.due, 1), opts.today)}, 9:00 AM`, label: 'Ongoing overdue reminders', detail: `Daily through ${formatDate(addDays(opts.due, 3), opts.today)}, then every 3 days (e.g. ${formatDate(addDays(opts.due, 6), opts.today)}) while open`, tone: 'after' });
		} else if (enabled.has('after')) {
			addDaySlot('after', addDays(opts.due, OVERDUE_AFTER_DAYS), 'Overdue reminder', '2 days after due, if still open', 'after');
		}
	}
	return { steps, activeCount: steps.filter((s) => !s.skipped).length, ongoing: Boolean(validDue && (enabled.has('overdue') || opts.urgent)) };
}
