import { addDays, daysBetween, formatDate, formatTimeRange, isTime, todayIn } from '../dates.ts';
import {
	checklistKey, decisionKey, isAllLeadTitle, MAX_REPEATS, meetingTeams, parseAgendaDocument, planLines, questionsOf,
	sameChecklistLine, sameDecisionLine, type AttendanceRow, type Content, type FormWithCount, type LiveRoundEntry,
	type LiveRoundState, type LiveTimerState, type LiveVoteChoice, type MeetingLiveSnapshot, type Revision
} from '../meetings.ts';
import { canEditMeeting, canSeeMeeting, isExec } from '../perm.ts';
import type { AttendanceStatus, Env, FormResponse, Meeting, MeetingKind, MeetingRow, Member, Viewer } from '../types.ts';
import { all, first, HOST_NAMES, meetingById, MEETING_EXPECTED, MEETING_SELECT, MEETING_TEAMS_JSON, MEETING_VISIBLE, run, teamsByMember, visible, type Param } from './db.ts';
import { id, isHttpUrl, list, str } from './form.ts';

export { canWrite } from '../meetings.ts';

export const FILE_LIMIT = 32 * 1024 * 1024;
export const FILE_PART = 1024 * 1024;
export const MEETING_FILE_BUDGET = 64 * FILE_PART;
export const TOTAL_FILE_BUDGET = 256 * FILE_PART;

export const MEETING_LIST_COLS = `m.id, m.team_id, m.kind, m.series_id, m.title, m.date, m.time, m.end_time, m.location, m.host_id, m.cohost_id, m.all_leads, m.created_by, m.reminded_day_for, m.reminded_soon_for, m.publish_website, '' AS agenda, '' AS notes, '' AS summary, '' AS doc_url, '' AS public_summary`;

export const MEETING_HOME_SELECT = `SELECT ${MEETING_LIST_COLS}, tm.name AS team_name, tm.kind AS team_kind, ${HOST_NAMES}, ${MEETING_TEAMS_JSON} FROM meetings m JOIN teams tm ON tm.id = m.team_id`;

export const UPCOMING_LIST_SELECT = `SELECT ${MEETING_LIST_COLS}, tm.name AS team_name, tm.kind AS team_kind, ${HOST_NAMES}, ${MEETING_TEAMS_JSON}, 0 AS present, 0 AS marked, 0 AS actions, 0 AS open_actions FROM meetings m JOIN teams tm ON tm.id = m.team_id`;

export const LIST_SELECT = `
	SELECT ${MEETING_LIST_COLS}, tm.name AS team_name, tm.kind AS team_kind, ${HOST_NAMES}, ${MEETING_TEAMS_JSON},
		(SELECT COUNT(*) FROM attendance x WHERE x.meeting_id = m.id AND x.status IN ('present', 'late')) AS present,
		(SELECT COUNT(*) FROM attendance x WHERE x.meeting_id = m.id) AS marked,
		(SELECT COUNT(*) FROM tasks t WHERE t.meeting_id = m.id) AS actions,
		(SELECT COUNT(*) FROM tasks t WHERE t.meeting_id = m.id AND t.status = 'open') AS open_actions
	FROM meetings m JOIN teams tm ON tm.id = m.team_id`;

const timeFmtCache = new Map<string, Intl.DateTimeFormat>();
const timeFmt = (timeZone: string) => {
	let f = timeFmtCache.get(timeZone);
	if (!f) timeFmtCache.set(timeZone, (f = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })));
	return f;
};

export const clubNow = (timeZone: string, now = new Date()) => ({
	date: todayIn(timeZone, now),
	time: timeFmt(timeZone).format(now)
});

export function meetingTiming(m: Pick<Meeting, 'date' | 'time' | 'end_time'>, timeZone: string, now = new Date()) {
	const { date, time } = clubNow(timeZone, now);
	return { started: date > m.date || (date === m.date && time >= m.time), ended: date > m.date || (date === m.date && !!m.end_time && time >= m.end_time) };
}

export const notOver = (alias: string, date: string, time: string) =>
	`(${alias}.date > ${date} OR (${alias}.date = ${date} AND (${alias}.end_time = '' OR ${alias}.end_time > ${time})))`;

export function mayCheckIn(m: Pick<Meeting, 'kind' | 'date' | 'time' | 'end_time'>, timeZone: string, mine: { status: AttendanceStatus | null; self_report: number | null } | null | undefined, now = new Date()) {
	const t = meetingTiming(m, timeZone, now);
	return t.started && !t.ended && (m.kind === 'event' || !!mine) && (!mine?.status || mine.self_report === 1);
}

export const meetingLine = (m: { date: string; time: string; end_time: string; location: string }, today: string) =>
	[`${formatDate(m.date, today)}, ${formatTimeRange(m.time, m.end_time)}`, m.location].filter(Boolean).join(' · ');

export async function nextTeamMeetings(db: D1Database, timeZone: string, now = new Date()): Promise<Map<number, string>> {
	const { date, time } = clubNow(timeZone, now);
	const rows = await all<{ team_id: number; date: string; time: string; end_time: string; location: string }>(
		db,
		`SELECT COALESCE(mt.team_id, m.team_id) AS team_id, m.date, m.time, m.end_time, m.location FROM meetings m LEFT JOIN meeting_teams mt ON mt.meeting_id = m.id
		 WHERE m.kind = 'meeting' AND m.series_id IS NOT NULL AND m.time != '' AND ${notOver('m', '?1', '?2')} ORDER BY m.date, m.time`,
		date, time
	);
	const out = new Map<number, string>();
	for (const r of rows) if (r.team_id && !out.has(r.team_id)) out.set(r.team_id, meetingLine(r, date));
	return out;
}

const OOXML: Record<string, [string, string]> = {
	docx: ['word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
	pptx: ['ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
	xlsx: ['xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
};
const OLE: Record<string, string> = { doc: 'application/msword', ppt: 'application/vnd.ms-powerpoint', xls: 'application/vnd.ms-excel' };

export function meetingFileType(name: string, bytes: ArrayBuffer, limit = FILE_LIMIT): string | null {
	const data = new Uint8Array(bytes), ext = name.split('.').pop()?.toLowerCase(), head = data.subarray(0, 32), sig = String.fromCharCode(...head);
	if (!name || name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(name) || !data.length || data.length > limit) return null;
	if (ext === 'txt') {
		try { new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(data); return data.includes(0) ? null : 'text/plain'; } catch { return null; }
	}
	if (ext === 'pdf' && sig.startsWith('%PDF-')) return 'application/pdf';
	if (ext && OOXML[ext] && sig.startsWith('PK\x03\x04')) {
		const dir = new TextDecoder().decode(data);
		return dir.includes('[Content_Types].xml') && dir.includes(OOXML[ext][0]) ? OOXML[ext][1] : null;
	}
	if (ext && OLE[ext] && sig.startsWith('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')) return OLE[ext];
	if (ext === 'png' && sig.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
	if ((ext === 'jpg' || ext === 'jpeg') && head[0] === 255 && head[1] === 216 && head[2] === 255) return 'image/jpeg';
	if (ext === 'gif' && /^GIF8[79]a/.test(sig)) return 'image/gif';
	if (ext === 'webp' && sig.startsWith('RIFF') && sig.slice(8, 12) === 'WEBP') return 'image/webp';
	if (ext === 'wav' && sig.startsWith('RIFF') && sig.slice(8, 12) === 'WAVE') return 'audio/wav';
	if (ext === 'mp3' && (sig.startsWith('ID3') || (head[0] === 255 && (head[1] & 224) === 224))) return 'audio/mpeg';
	if (ext === 'ogg' && sig.startsWith('OggS') && /OpusHead|vorbis/.test(String.fromCharCode(...data.subarray(0, 512)))) return 'audio/ogg';
	if (ext === 'flac' && sig.startsWith('fLaC')) return 'audio/flac';
	if (ext === 'm4a' && sig.slice(4, 8) === 'ftyp' && ['M4A ', 'M4B '].includes(sig.slice(8, 12))) return 'audio/mp4';
	return null;
}

export async function loadMeeting(env: Env, v: Viewer, raw: string) {
	const meetingId = id(raw);
	if (!meetingId) return null;
	const row = await first<MeetingRow & { _listed?: number }>(
		env.DB,
		`${MEETING_SELECT.replace('SELECT m.*,', 'SELECT m.*, (EXISTS (SELECT 1 FROM attendance WHERE meeting_id = m.id AND member_id = ?2) OR EXISTS (SELECT 1 FROM meeting_invites WHERE meeting_id = m.id AND member_id = ?2)) AS _listed,')} WHERE m.id = ?1`,
		meetingId,
		v.id
	);
	if (!row) return null;
	const { _listed, ...m } = row;
	return canSeeMeeting(v, m as MeetingRow, !!_listed) ? (m as MeetingRow) : null;
}

export function readMeeting(form: Record<string, unknown>) {
	const docUrl = str(form.doc_url, 500), time = str(form.time), end = str(form.end_time), picked = list(form.team), title = str(form.title, 200);
	const allLeads = str(form.all_leads) === '1' || isAllLeadTitle(title);
	const [host = null, cohost = null] = [...new Set([id(form.host), id(form.cohost)].filter((x): x is number => x !== null))];
	return {
		allLeads, kind: (!allLeads && picked.includes('club') ? 'event' : 'meeting') as MeetingKind,
		teamIds: [...new Set(picked.map(Number))].filter((n) => Number.isInteger(n) && n > 0),
		title, date: str(form.date), time: isTime(time) ? time : '', endTime: isTime(time) && isTime(end) ? end : '',
		badTime: isTime(end) && (!isTime(time) || end <= time), location: str(form.location, 200),
		docUrl: docUrl && isHttpUrl(docUrl) ? docUrl : '', agenda: str(form.agenda, 50_000), notes: str(form.notes, 100_000),
		publishWebsite: str(form.publish_website) === '1', publicSummary: str(form.public_summary, 500), host, cohost,
		people: [...new Set(list(form.person).map(Number))].filter((n) => Number.isInteger(n) && n > 0), synced: str(form.people_synced) === '1'
	};
}

export async function invitesAndSkips(db: D1Database, m: ReturnType<typeof readMeeting>, teamIds: number[]) {
	if (m.allLeads || m.kind === 'event') return { invites: [], skips: [] };
	const teamsOf = await teamsByMember(db);
	const onTeams = (memberId: number) => teamsOf.get(memberId)?.some((t) => teamIds.includes(t)) ?? false;
	const ticked = new Set(m.people);
	return { invites: m.people.filter((p) => !onTeams(p)), skips: m.synced ? [...teamsOf.keys()].filter((p) => onTeams(p) && !ticked.has(p)) : [] };
}

export async function pickedFor(db: D1Database, m: MeetingRow, teamsOf: Map<number, number[]>, people: Member[]) {
	if (m.all_leads) return new Set((await all<{ member_id: number }>(db, 'SELECT member_id FROM all_lead_attendees')).map((p) => p.member_id));
	if (m.kind === 'event') return new Set(people.map((p) => p.id));
	const [invites, skips] = await Promise.all([
		all<{ member_id: number }>(db, 'SELECT member_id FROM meeting_invites WHERE meeting_id = ?', m.id),
		all<{ member_id: number }>(db, 'SELECT member_id FROM meeting_skips WHERE meeting_id = ?', m.id)
	]);
	const teamIds = meetingTeams(m).map((t) => t.id), skipped = new Set(skips.map((r) => r.member_id)), picked = new Set(invites.map((r) => r.member_id));
	for (const p of people) if (!skipped.has(p.id) && teamsOf.get(p.id)?.some((t) => teamIds.includes(t))) picked.add(p.id);
	return picked;
}

const setJoin = (db: D1Database, table: string, col: string, refTable: string, vals: number[], ids: string, params: (string | number)[]) => [
	db.prepare(`DELETE FROM ${table} WHERE meeting_id IN (${ids})`).bind(...params),
	db.prepare(`INSERT INTO ${table} (meeting_id, ${col}) SELECT mt.id, j.value FROM meetings mt, json_each(?${params.length + 1}) j WHERE mt.id IN (${ids}) AND j.value IN (SELECT id FROM ${refTable})`).bind(...params, JSON.stringify(vals))
];
export const setWho = (db: D1Database, who: { invites: number[]; skips: number[] }, ids: string, ...params: (string | number)[]) => [
	...setJoin(db, 'meeting_invites', 'member_id', 'members', who.invites, ids, params),
	...setJoin(db, 'meeting_skips', 'member_id', 'members', who.skips, ids, params)
];
export const setTeams = (db: D1Database, teamIds: number[], ids: string, ...params: (string | number)[]) => setJoin(db, 'meeting_teams', 'team_id', 'teams', teamIds, ids, params);

export async function runnerFor(db: D1Database, v: Viewer, existing?: MeetingRow) {
	if (existing?.kind === 'event' || existing?.all_leads) return existing.team_id;
	return isExec(v) ? ((await first<{ id: number }>(db, "SELECT id FROM teams WHERE kind = 'exec' AND archived = 0 ORDER BY id"))?.id ?? null) : ([...v.leadOf][0] ?? null);
}

export function repeatDates(firstDate: string, every: number, until: string) {
	const dates = [firstDate];
	if (every !== 7 && every !== 14) return dates;
	for (let d = addDays(firstDate, every); d <= until && dates.length < MAX_REPEATS; d = addDays(d, every)) dates.push(d);
	return dates;
}

export const LATER_IN_SERIES = 'FROM meetings WHERE series_id = ?1 AND date > ?2 AND team_id = ?3';
export const laterInSeries = (db: D1Database, m: MeetingRow) =>
	m.series_id ? all<{ id: number; date: string }>(db, `SELECT id, date ${LATER_IN_SERIES} ORDER BY date, id`, m.series_id, m.date, m.team_id) : Promise.resolve([]);
export const cadence = (date: string, later: { date: string }[]) => (later[0] && daysBetween(date, later[0].date) === 14 ? 14 : 7);

export const rosterFor = (db: D1Database, m: MeetingRow) =>
	all<Member & { status: AttendanceStatus | null; self_report: number | null }>(
		db,
		`SELECT mb.*, a.status, a.self_report FROM members mb LEFT JOIN attendance a ON a.member_id = mb.id AND a.meeting_id = ?1
		 WHERE (a.status IS NOT NULL AND (?3 = 0 OR mb.id IN (SELECT member_id FROM all_lead_attendees))) OR (?2 = 'meeting' AND mb.active = 1 AND ${MEETING_EXPECTED})
		 ORDER BY mb.name COLLATE NOCASE`,
		m.id, m.kind, m.all_leads
	);

export async function openCheckIns(db: D1Database, v: Viewer, zone: string, now = new Date()) {
	const rows = await all<Pick<Meeting, 'id' | 'title' | 'kind' | 'date' | 'time' | 'end_time'> & { status: AttendanceStatus | null; self_report: number | null; listed: number }>(
		db,
		`SELECT m.id, m.title, m.kind, m.date, m.time, m.end_time, a.status, a.self_report, (a.status IS NOT NULL OR (m.kind = 'meeting' AND ${MEETING_EXPECTED.replaceAll('?1', 'm.id')})) AS listed
		 FROM meetings m JOIN members mb ON mb.id = ?1 LEFT JOIN attendance a ON a.meeting_id = m.id AND a.member_id = mb.id
		 WHERE m.date = ?2 AND ${visible(v, MEETING_VISIBLE)} ORDER BY m.time, m.id`,
		v.id, todayIn(zone, now)
	);
	return rows.filter((r) => mayCheckIn(r, zone, r.listed ? r : null, now)).map(({ id, title, status }) => ({ id, title, status }));
}

export async function attendanceHistory(db: D1Database, m: MeetingRow, v: Viewer) {
	const history = await all<Pick<MeetingRow, 'id' | 'title' | 'date' | 'time' | 'end_time'>>(
		db,
		`SELECT m.id, m.title, m.date, m.time, m.end_time FROM meetings m
		 WHERE ${visible(v, MEETING_VISIBLE)} AND m.all_leads = ${m.all_leads ? 1 : 0} AND m.kind = ?2 AND (m.date, m.time, m.id) <= (?3, ?4, ?5)
		 AND (?2 = 'event' OR EXISTS (SELECT 1 FROM meeting_teams mt WHERE mt.meeting_id = m.id AND mt.team_id IN (SELECT team_id FROM meeting_teams WHERE meeting_id = ?5)))
		 ORDER BY m.date DESC, m.time DESC, m.id DESC LIMIT 40`,
		v.id, m.kind, m.date, m.time, m.id
	);
	if (!history.some((x) => x.id === m.id)) history.unshift({ id: m.id, title: m.title, date: m.date, time: m.time, end_time: m.end_time });
	const ids = JSON.stringify(history.map((x) => x.id));
	const [rows, expected] = await Promise.all([
		all<AttendanceRow>(db, 'SELECT * FROM attendance WHERE meeting_id IN (SELECT value FROM json_each(?))', ids),
		m.kind === 'event' ? [] : all<{ meeting_id: number; member_id: number }>(db, `SELECT record.id AS meeting_id, mb.id AS member_id FROM meetings record CROSS JOIN members mb WHERE record.id IN (SELECT value FROM json_each(?1)) AND mb.active = 1 AND ${MEETING_EXPECTED.replaceAll('?1', 'record.id')}`, ids)
	]);
	return { history: history.reverse(), rows, expected };
}

export async function meetingContent(db: D1Database, meetingId: number): Promise<Content> {
	const [agenda, files] = await Promise.all([
		all<Content['agenda'][number]>(db, 'SELECT a.*, n.body, n.version AS note_version FROM meeting_agenda a LEFT JOIN meeting_speaker_notes n ON n.agenda_id = a.id WHERE a.meeting_id = ? ORDER BY a.position, a.id', meetingId),
		all<Content['files'][number]>(
			db,
			`SELECT f.id, f.agenda_id, f.author_id, m.name AS author_name, f.created_at, COALESCE(f.display_name, f.name) AS name, f.media_type, f.size, NULL AS url, f.name AS original_name FROM meeting_attachments f LEFT JOIN members m ON m.id = f.author_id WHERE f.meeting_id = ?1 AND f.removed = 0
			 UNION ALL SELECT l.id, NULL, l.author_id, m.name, l.created_at, l.name, 'text/uri-list', 0, l.url, l.name FROM meeting_library_links l LEFT JOIN members m ON m.id = l.author_id WHERE l.meeting_id = ?1 AND l.removed = 0 ORDER BY 5 DESC, 1 DESC`,
			meetingId
		)
	]);
	return { agenda, files };
}

export const tooBig = (request: Request, limit = FILE_LIMIT) => Number(request.headers.get('content-length') ?? 0) > limit + 65536;

export async function attachmentFiles(value: unknown, limit = FILE_LIMIT): Promise<{ name: string; bytes: ArrayBuffer; type: string }[] | null> {
	const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
	const files: { name: string; bytes: ArrayBuffer; type: string }[] = [];
	let total = 0;
	for (const file of values) {
		if (file === '') continue;
		if (typeof file === 'string' || !(file instanceof File)) return null;
		if (!file.name && !file.size) continue;
		total += file.size;
		if (!file.size || total > limit) return null;
		const bytes = await file.arrayBuffer(), type = meetingFileType(file.name, bytes, limit);
		if (!type) return null;
		files.push({ name: file.name, bytes, type });
	}
	return files;
}

export const summaryRevisions = (db: D1Database, meeting: number) => all<Revision>(db, 'SELECT * FROM meeting_summary_revisions WHERE meeting_id = ? ORDER BY id', meeting);
export const formForMeeting = (db: D1Database, meetingId: number) => first<FormWithCount>(db, 'SELECT f.*, (SELECT COUNT(*) FROM form_responses r WHERE r.form_id = f.id) AS responses FROM forms f WHERE f.meeting_id = ?', meetingId);
export const shortToken = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
export async function editableMeeting(env: Env, v: Viewer, raw: string) {
	const mid = id(raw), m = mid ? await meetingById(env.DB, mid) : null;
	return m && canEditMeeting(v, m) ? m : null;
}
export async function responsesFor(env: Env, v: Viewer, raw: string) {
	const m = await editableMeeting(env, v, raw), f = m && (await formForMeeting(env.DB, m.id));
	if (!m || !f) return null;
	const rows = await all<FormResponse>(env.DB, 'SELECT * FROM form_responses WHERE form_id = ? ORDER BY created_at', f.id);
	return { m, f, questions: questionsOf(f), rows: rows.map((r) => ({ ...r, a: JSON.parse(r.answers) as Record<string, string> })) };
}

export type ChecklistRow = { id: number; title: string; done: number };
export type DecisionRow = { id: number; question: string; summary: string; decided_by: number | null };
export type Opened = { base: string; checklistIds: number[]; decisionIds: number[] };
export type Write = { sql: string; params: (string | number | null)[] };

export function agendaWrites(input: { meetingId: number; viewerId: number; text: string; opened?: Opened; checklist: ChecklistRow[]; decisions: DecisionRow[]; now: string }) {
	const { meetingId, viewerId, opened, now } = input;
	const doc = parseAgendaDocument(input.text), base = opened ? parseAgendaDocument(opened.base) : null;
	const agenda = doc.agenda.slice(0, 50_000);
	const writes: Write[] = [
		{ sql: 'UPDATE meetings SET agenda = ? WHERE id = ?', params: [agenda, meetingId] },
		{ sql: 'UPDATE meeting_agenda SET removed = 1 WHERE meeting_id = ? AND removed = 0', params: [meetingId] }
	];
	const opening = <T>(lines: T[] | null | undefined, ids: number[] | undefined, stored: { id: number; line: T }[]) =>
		lines && ids && lines.length === ids.length ? lines.map((line, i) => ({ id: ids[i], line })) : stored;

	const items = doc.checklist ?? (base ? [] : null);
	if (items) {
		const before = opening(base?.checklist, opened?.checklistIds, input.checklist.map((c) => ({ id: c.id, line: { title: c.title, done: !!c.done } })));
		const plan = planLines(before, items, sameChecklistLine, checklistKey);
		const moved = plan.order.length !== before.length || plan.order.some((cid, i) => cid !== before[i].id);
		for (const e of plan.edits) writes.push({ sql: 'UPDATE meeting_checklist SET title = COALESCE(?, title), done = COALESCE(?, done) WHERE id = ? AND meeting_id = ?', params: [e.to.title !== e.from.title ? e.to.title.slice(0, 300) : null, e.to.done !== e.from.done ? Number(e.to.done) : null, e.id, meetingId] });
		for (const rid of plan.removed) writes.push({ sql: 'DELETE FROM meeting_checklist WHERE id = ? AND meeting_id = ?', params: [rid, meetingId] });
		if (moved || plan.edits.length) {
			plan.order.forEach((cid, i) => writes.push(cid !== null
				? { sql: 'UPDATE meeting_checklist SET sort = ? WHERE id = ? AND meeting_id = ?', params: [i + 1, cid, meetingId] }
				: { sql: 'INSERT INTO meeting_checklist (meeting_id, title, done, sort, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)', params: [meetingId, items[i].title.slice(0, 300), Number(items[i].done), i + 1, viewerId, now] }));
		}
	}

	const lines = doc.decisions ?? (base ? [] : null);
	if (lines) {
		const before = opening(base?.decisions, opened?.decisionIds, input.decisions.map((d) => ({ id: d.id, line: { question: d.question, summary: d.summary } })));
		const plan = planLines(before, lines, sameDecisionLine, decisionKey);
		const stored = new Map(input.decisions.map((d) => [d.id, d])), added = [...plan.added];
		for (const e of plan.edits) {
			const row = stored.get(e.id);
			if (!row) { added.push(e.to); continue; }
			const question = (e.to.question !== e.from.question ? e.to.question : row.question).slice(0, 2000);
			const summary = (e.to.summary !== e.from.summary ? e.to.summary : row.summary).slice(0, 2000);
			writes.push({ sql: 'UPDATE meeting_decisions SET question = ?, summary = ?, decided_by = ? WHERE id = ? AND meeting_id = ?', params: [question, summary, !summary ? null : !row.summary ? viewerId : row.decided_by, e.id, meetingId] });
		}
		for (const d of added) writes.push({ sql: "INSERT INTO meeting_decisions (meeting_id, question, summary, kb_slug, kb_title, decided_by, created_at) VALUES (?, ?, ?, '', '', ?, ?)", params: [meetingId, d.question.slice(0, 2000), d.summary.slice(0, 2000), d.summary ? viewerId : null, now] });
		for (const rid of plan.removed) writes.push({ sql: 'DELETE FROM meeting_decisions WHERE id = ? AND meeting_id = ?', params: [rid, meetingId] });
	}
	return { agenda, writes };
}

type StateRow = { meeting_id: number; timer_label: string; timer_duration_sec: number; timer_ends_at: string; timer_remaining_sec: number; active_round_id: number | null; updated_at: string };
type RoundRow = { id: number; meeting_id: number; kind: 'input' | 'vote'; prompt: string; revealed: number; closed: number; created_by: number | null; created_at: string };
type EntryRow = { id: number; round_id: number; member_id: number; name: string; vote: LiveVoteChoice; body: string; upvoters: string; updated_at: string };

const parseUpvoters = (raw: string): number[] => {
	try { const p = JSON.parse(raw); return Array.isArray(p) ? p.filter((x): x is number => Number.isInteger(x) && x > 0) : []; } catch { return []; }
};

export function computeTimer(row: StateRow | null, nowMs: number): LiveTimerState {
	if (!row || (row.timer_duration_sec <= 0 && !row.timer_ends_at && row.timer_remaining_sec <= 0)) {
		return { label: '', durationSec: 0, endsAt: '', remainingSec: 0, running: false, expired: false };
	}
	if (row.timer_ends_at) {
		const endMs = Date.parse(row.timer_ends_at);
		if (Number.isFinite(endMs)) {
			const remainingSec = Math.max(0, Math.ceil((endMs - nowMs) / 1000));
			return { label: row.timer_label, durationSec: row.timer_duration_sec, endsAt: row.timer_ends_at, remainingSec, running: remainingSec > 0, expired: remainingSec === 0 };
		}
	}
	const rem = Math.max(0, row.timer_remaining_sec);
	return { label: row.timer_label, durationSec: row.timer_duration_sec, endsAt: '', remainingSec: rem, running: false, expired: row.timer_duration_sec > 0 && rem === 0 };
}

const voteCounts = (entries: EntryRow[]) => entries.reduce((c, e) => (e.vote === 'up' ? c.up++ : e.vote === 'sideways' ? c.sideways++ : e.vote === 'down' && c.down++, c), { up: 0, sideways: 0, down: 0 });

function formatRound(round: RoundRow, entries: EntryRow[], viewerId: number): LiveRoundState {
	const revealed = !!round.revealed, closed = !!round.closed, mine = entries.find((e) => e.member_id === viewerId);
	const rank = (v: LiveVoteChoice) => (v === 'down' ? 0 : v === 'sideways' ? 1 : 2);
	const mappedEntries: LiveRoundEntry[] = revealed
		? entries.map((e) => {
			const voters = parseUpvoters(e.upvoters);
			return { id: e.id, memberId: e.member_id, name: e.name, vote: e.vote, body: e.body, upvotes: voters.length, iUpvoted: voters.includes(viewerId), updatedAt: e.updated_at };
		}).sort((a, b) => (round.kind === 'vote' ? rank(a.vote) - rank(b.vote) || a.name.localeCompare(b.name) : b.upvotes - a.upvotes || a.updatedAt.localeCompare(b.updatedAt)))
		: [];
	return {
		id: round.id, kind: round.kind, prompt: round.prompt, revealed, closed, createdAt: round.created_at,
		submittedCount: entries.length, submittedMemberIds: entries.map((e) => e.member_id),
		myEntry: mine ? { vote: mine.vote, body: mine.body } : null, entries: mappedEntries,
		...(round.kind === 'vote' && revealed ? { counts: voteCounts(entries) } : {})
	};
}

export async function getMeetingLiveSnapshot(db: D1Database, meetingId: number, viewerId: number, canManage: boolean, nowMs = Date.now()): Promise<MeetingLiveSnapshot> {
	const [state, rounds] = await Promise.all([
		first<StateRow>(db, 'SELECT * FROM meeting_live_state WHERE meeting_id = ?', meetingId).catch(() => null),
		all<RoundRow>(db, 'SELECT * FROM meeting_rounds WHERE meeting_id = ? ORDER BY id DESC LIMIT 40', meetingId).catch(() => [])
	]);
	const roundIds = rounds.map((r) => r.id);
	const entryRows = roundIds.length
		? await all<EntryRow>(db, `SELECT e.id, e.round_id, e.member_id, m.name, e.vote, e.body, e.upvoters, e.updated_at FROM meeting_round_entries e JOIN members m ON m.id = e.member_id WHERE e.round_id IN (${roundIds.map(() => '?').join(',')}) ORDER BY e.updated_at ASC, e.id ASC`, ...roundIds).catch(() => [])
		: [];
	const byRound = new Map<number, EntryRow[]>();
	for (const e of entryRows) (byRound.get(e.round_id) ?? byRound.set(e.round_id, []).get(e.round_id)!).push(e);
	const roundsById: Record<number, LiveRoundState> = {};
	for (const r of rounds) roundsById[r.id] = formatRound(r, byRound.get(r.id) ?? [], viewerId);
	const activeRow = state?.active_round_id ? (rounds.find((r) => r.id === state.active_round_id) ?? null) : null;
	const recentRounds = rounds.filter((r) => r.id !== activeRow?.id).slice(0, 6).map((r) => {
		const entries = byRound.get(r.id) ?? [];
		return { id: r.id, kind: r.kind, prompt: r.prompt, revealed: !!r.revealed, closed: !!r.closed, submittedCount: entries.length, ...(r.kind === 'vote' && r.revealed ? { counts: voteCounts(entries) } : {}) };
	});
	return { serverNow: new Date(nowMs).toISOString(), canManage, timer: computeTimer(state, nowMs), activeRound: activeRow ? (roundsById[activeRow.id] ?? null) : null, roundsById, recentRounds };
}

const ensureLiveState = (db: D1Database, meetingId: number) => run(db, 'INSERT OR IGNORE INTO meeting_live_state (meeting_id) VALUES (?)', meetingId);
const updateLive = (db: D1Database, setSql: string, meetingId: number, ...params: Param[]) =>
	run(db, `UPDATE meeting_live_state SET ${setSql}, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE meeting_id = ?`, ...params, meetingId);

export async function startMeetingTimer(db: D1Database, meetingId: number, durationSec: number, label: string, nowMs = Date.now()) {
	const clamped = Math.max(10, Math.min(180 * 60, Math.round(durationSec)));
	await ensureLiveState(db, meetingId);
	await updateLive(db, 'timer_label = ?, timer_duration_sec = ?, timer_ends_at = ?, timer_remaining_sec = ?', meetingId, label.trim().slice(0, 120), clamped, new Date(nowMs + clamped * 1000).toISOString(), clamped);
}

export async function pauseMeetingTimer(db: D1Database, meetingId: number, nowMs = Date.now()) {
	const state = await first<StateRow>(db, 'SELECT * FROM meeting_live_state WHERE meeting_id = ?', meetingId);
	if (state) await updateLive(db, "timer_ends_at = '', timer_remaining_sec = ?", meetingId, computeTimer(state, nowMs).remainingSec);
}

export async function resumeMeetingTimer(db: D1Database, meetingId: number, nowMs = Date.now()) {
	const state = await first<StateRow>(db, 'SELECT * FROM meeting_live_state WHERE meeting_id = ?', meetingId);
	if (state && state.timer_remaining_sec > 0) await updateLive(db, 'timer_ends_at = ?', meetingId, new Date(nowMs + state.timer_remaining_sec * 1000).toISOString());
}

export async function adjustMeetingTimer(db: D1Database, meetingId: number, deltaSec: number, nowMs = Date.now()) {
	const state = await first<StateRow>(db, 'SELECT * FROM meeting_live_state WHERE meeting_id = ?', meetingId);
	if (!state) return;
	const cur = computeTimer(state, nowMs), nextRem = Math.max(0, Math.min(180 * 60, cur.remainingSec + Math.round(deltaSec)));
	const nextEndsAt = cur.running || (cur.expired && nextRem > 0) ? new Date(nowMs + nextRem * 1000).toISOString() : '';
	await updateLive(db, 'timer_duration_sec = ?, timer_remaining_sec = ?, timer_ends_at = ?', meetingId, Math.max(state.timer_duration_sec, nextRem), nextRem, nextEndsAt);
}

export async function clearMeetingTimer(db: D1Database, meetingId: number) {
	await ensureLiveState(db, meetingId);
	await updateLive(db, "timer_label = '', timer_duration_sec = 0, timer_ends_at = '', timer_remaining_sec = 0", meetingId);
}

export async function createEmbeddedAsk(db: D1Database, meetingId: number, memberId: number, prompt: string): Promise<number> {
	const clean = prompt.trim().slice(0, 240);
	if (!clean) throw new Error('Enter a question.');
	const created = await first<{ id: number }>(db, "INSERT INTO meeting_rounds (meeting_id, kind, prompt, created_by) VALUES (?, 'input', ?, ?) RETURNING id", meetingId, clean, memberId);
	if (!created) throw new Error('Could not create question.');
	return created.id;
}

export async function startMeetingRound(db: D1Database, meetingId: number, memberId: number, kind: 'input' | 'vote', prompt: string, timerSec = 0, nowMs = Date.now()) {
	const clean = prompt.trim().slice(0, 240);
	if (!clean) throw new Error('Enter a prompt.');
	await ensureLiveState(db, meetingId);
	const created = await first<{ id: number }>(db, 'INSERT INTO meeting_rounds (meeting_id, kind, prompt, created_by) VALUES (?, ?, ?, ?) RETURNING id', meetingId, kind, clean, memberId);
	if (!created) throw new Error('Could not create round.');
	await updateLive(db, 'active_round_id = ?', meetingId, created.id);
	if (timerSec >= 10) await startMeetingTimer(db, meetingId, timerSec, clean, nowMs);
	return created.id;
}

export const revealMeetingRound = (db: D1Database, meetingId: number, roundId: number) => run(db, 'UPDATE meeting_rounds SET revealed = 1 WHERE id = ? AND meeting_id = ?', roundId, meetingId);

export async function closeMeetingRound(db: D1Database, meetingId: number, roundId: number) {
	await db.batch([
		db.prepare('UPDATE meeting_rounds SET revealed = 1, closed = 1 WHERE id = ? AND meeting_id = ?').bind(roundId, meetingId),
		db.prepare("UPDATE meeting_live_state SET active_round_id = CASE WHEN active_round_id = ? THEN NULL ELSE active_round_id END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE meeting_id = ?").bind(roundId, meetingId)
	]);
}

export async function reopenMeetingRound(db: D1Database, meetingId: number, roundId: number) {
	if (await first(db, 'SELECT id FROM meeting_rounds WHERE id = ? AND meeting_id = ?', roundId, meetingId)) {
		await run(db, 'UPDATE meeting_rounds SET closed = 0 WHERE id = ? AND meeting_id = ?', roundId, meetingId);
	}
}

export async function submitRoundEntry(db: D1Database, meetingId: number, roundId: number, memberId: number, vote: string, body: string) {
	const round = await first<RoundRow>(db, 'SELECT * FROM meeting_rounds WHERE id = ? AND meeting_id = ?', roundId, meetingId);
	if (!round || round.closed) throw new Error('Round is closed.');
	const isVote = round.kind === 'vote';
	if (isVote && !['up', 'sideways', 'down'].includes(vote)) throw new Error('Pick a vote option.');
	const clean = body.trim().slice(0, isVote ? 400 : 1000);
	if (!clean) throw new Error(isVote ? 'Explain your reasoning for this vote.' : 'Write a short response first.');
	await run(
		db,
		"INSERT INTO meeting_round_entries (round_id, member_id, vote, body) VALUES (?, ?, ?, ?) ON CONFLICT (round_id, member_id) DO UPDATE SET vote = excluded.vote, body = excluded.body, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
		roundId, memberId, isVote ? vote : '', clean
	);
}

export async function toggleRoundEntryUpvote(db: D1Database, meetingId: number, entryId: number, memberId: number) {
	const row = await first<{ id: number; upvoters: string; revealed: number; closed: number }>(
		db, 'SELECT e.id, e.upvoters, r.revealed, r.closed FROM meeting_round_entries e JOIN meeting_rounds r ON r.id = e.round_id WHERE e.id = ? AND r.meeting_id = ?', entryId, meetingId
	);
	if (!row || !row.revealed || row.closed) return;
	const voters = parseUpvoters(row.upvoters);
	const next = voters.includes(memberId) ? voters.filter((x) => x !== memberId) : [...voters, memberId];
	await run(db, 'UPDATE meeting_round_entries SET upvoters = ? WHERE id = ?', JSON.stringify(next), row.id);
}
