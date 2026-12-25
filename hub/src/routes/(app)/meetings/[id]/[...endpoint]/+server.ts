import { error, json, redirect } from '@sveltejs/kit';
import { isDate } from '$lib/dates';
import { decodeDecisionTarget, defaultMeetingDecisionTarget, isPresident, normalizeScope, type DecisionScope } from '$lib/decisions';
import { extractEmbeddedBlocks, isRichHtml, preserveEmbeddedBlocks, sanitizeDocHtml } from '$lib/doc-html';
import { meetingTeams, type Agenda, type Attachment } from '$lib/meetings';
import { canEditMeeting, isExec } from '$lib/perm';
import { all, first, nowIso, run } from '$lib/server/db';
import { castDecisionVote, confirmDecision, createDecision, meetingDecisionBlocks, promoteRoundToDecision, rejectDecision, retireOrVetoDecision, syncSummaryDecisions, updateDecision } from '$lib/server/decisions';
import { id, list, readForm, str, withNotice } from '$lib/server/form';
import {
	adjustMeetingTimer, agendaWrites, attachmentFiles, canWrite, clearMeetingTimer, closeMeetingRound, createEmbeddedAsk,
	FILE_PART, getMeetingLiveSnapshot, loadMeeting, MEETING_FILE_BUDGET, meetingTiming, pauseMeetingTimer, reopenMeetingRound,
	resumeMeetingTimer, revealMeetingRound, startMeetingRound, startMeetingTimer, submitRoundEntry, toggleRoundEntryUpvote,
	tooBig, TOTAL_FILE_BUDGET, type ChecklistRow, type DecisionRow
} from '$lib/server/meetings';
import { notifyAssigned } from '$lib/server/reminders';
import { createTasks } from '$lib/server/tasks';
import type { MeetingRow, Viewer } from '$lib/types';
import type { RequestHandler } from './$types';

const canManageLive = (v: Viewer, m: MeetingRow) => canEditMeeting(v, m) || v.id === m.host_id || v.id === m.cohost_id;
const MANAGER_ONLY = new Set(['timer_start', 'timer_pause', 'timer_resume', 'timer_add', 'timer_clear', 'round_start', 'round_reveal', 'round_close', 'round_reopen', 'round_promote_decision', 'ask_create', 'decision_create', 'decision_record', 'decision_confirm', 'decision_reject', 'decision_retire', 'decision_update_scope']);
const noStore = { headers: { 'cache-control': 'no-store' } };
const parseIds = (v: unknown) => str(v, 20_000).split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);

async function livePayload(db: D1Database, v: Viewer, m: MeetingRow, extraAgenda = '', extra?: Record<string, unknown>) {
	const [snap, decisionsById, updates, attRows] = await Promise.all([
		getMeetingLiveSnapshot(db, m.id, v.id, canManageLive(v, m)),
		meetingDecisionBlocks(db, v, m.id, `${m.agenda}\n${m.summary ?? ''}\n${extraAgenda}`),
		all<{ member_id: number; name: string; body: string; updated_at: string }>(db, 'SELECT u.member_id, mb.name, u.body, u.updated_at FROM meeting_updates u JOIN members mb ON mb.id = u.member_id WHERE u.meeting_id = ? ORDER BY u.updated_at', m.id).catch(() => []),
		all<{ member_id: number; status: string }>(db, 'SELECT member_id, status FROM attendance WHERE meeting_id = ?', m.id).catch(() => [])
	]);
	const attendanceById: Record<number, string | null> = {};
	for (const r of attRows) attendanceById[r.member_id] = r.status;
	return json({ ...snap, decisionsById, updates, agenda: m.agenda, summary: m.summary ?? '', attendanceById, ...extra }, noStore);
}

export const GET: RequestHandler = async ({ params, request, url, locals: { env, viewer: v } }) => {
	const m = await loadMeeting(env, v, params.id);
	if (!m) error(404, 'Not found');
	if (params.endpoint === 'call') {
		if (!env.MEETING_ROOMS) return request.headers.get('upgrade')?.toLowerCase() === 'websocket' ? new Response('Video calls require MEETING_ROOMS.', { status: 503 }) : json({ count: 0, peers: [] });
		const stub = env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${m.id}`));
		if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
			const origin = request.headers.get('origin');
			if (origin !== url.origin) return new Response('Cross-origin WebSocket refused.', { status: 403 });
			const doUrl = new URL(url.toString());
			doUrl.pathname = `/meeting-${m.id}/ws`;
			const headers = new Headers(request.headers);
			headers.set('x-member-id', String(v.id));
			headers.set('x-member-name', v.name);
			headers.set('x-meeting-id', String(m.id));
			return stub.fetch(new Request(doUrl.toString(), { method: 'GET', headers }));
		}
		const res = await stub.fetch(`https://meeting-room/meeting-${m.id}/presence`);
		return res.ok ? new Response(res.body, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }) : json({ count: 0, peers: [] });
	}
	if (params.endpoint === 'live') return livePayload(env.DB, v, m);
	const fileMatch = /^files\/([^/]+)$/.exec(params.endpoint);
	if (fileMatch) {
		const file = await first<Attachment>(env.DB, 'SELECT * FROM meeting_attachments WHERE meeting_id = ? AND id = ? AND removed = 0', m.id, decodeURIComponent(fileMatch[1]));
		if (!file) error(404, 'Not found');
		const chunks = await all<{ data: number[] }>(env.DB, 'SELECT data FROM meeting_attachment_chunks WHERE file_id = ? ORDER BY part', file.id);
		const bytes = new Uint8Array(file.size);
		let off = 0;
		for (const { data } of chunks) (bytes.set(data, off), (off += data.length));
		if (off !== file.size) return new Response('File unavailable.', { status: 500 });
		const inline = url.searchParams.get('play') === '1' && file.media_type.startsWith('audio/');
		const filename = encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
		return new Response(bytes.buffer, { headers: { 'Content-Type': file.media_type, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`, 'Content-Security-Policy': "sandbox; default-src 'none'" } });
	}
	error(404, 'Not found');
};

export const POST: RequestHandler = async ({ params, request, locals: { env, viewer: v } }) => {
	const m = await loadMeeting(env, v, params.id);
	if (!m) error(404, 'Not found');
	const ep = params.endpoint, db = env.DB, path = `/meetings/${m.id}`;
	const wantsJson = request.headers.get('accept')?.includes('application/json') ?? false;

	if (ep === 'live') {
		const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
		const action = typeof body?.action === 'string' ? body.action : '';
		if (!action) return json({ error: 'Missing action' }, { status: 400 });
		if (MANAGER_ONLY.has(action) && !canManageLive(v, m)) return json({ error: 'Only hosts, execs, or leads can control live rounds.' }, { status: 403 });
		try {
			switch (action) {
				case 'timer_start': await startMeetingTimer(db, m.id, Number(body?.durationSec ?? 300), String(body?.label ?? '')); break;
				case 'timer_pause': await pauseMeetingTimer(db, m.id); break;
				case 'timer_resume': await resumeMeetingTimer(db, m.id); break;
				case 'timer_add': await adjustMeetingTimer(db, m.id, Number(body?.deltaSec ?? 60)); break;
				case 'timer_clear': await clearMeetingTimer(db, m.id); break;
				case 'round_start': await startMeetingRound(db, m.id, v.id, body?.kind === 'vote' ? 'vote' : 'input', String(body?.prompt ?? ''), Number(body?.timerSec ?? 0) || 0); break;
				case 'round_reveal': await revealMeetingRound(db, m.id, Number(body?.roundId ?? 0)); break;
				case 'round_close': await closeMeetingRound(db, m.id, Number(body?.roundId ?? 0)); break;
				case 'round_reopen': await reopenMeetingRound(db, m.id, Number(body?.roundId ?? 0)); break;
				case 'round_promote_decision': {
					const scope = typeof body?.scope === 'string' && body.scope.trim() ? (normalizeScope(body.scope) as DecisionScope) : undefined;
					const promoted = await promoteRoundToDecision(db, v, m.id, Number(body?.roundId ?? 0), { title: typeof body?.title === 'string' ? body.title : undefined, rule: typeof body?.rule === 'string' ? body.rule : undefined, scope, teamId: Number(body?.teamId ?? 0) || undefined, presidentOverride: !!body?.presidentOverride }, env.TIMEZONE);
					return livePayload(db, v, m, '', { promotedDecision: promoted });
				}
				case 'entry_submit': await submitRoundEntry(db, m.id, Number(body?.roundId ?? 0), v.id, String(body?.vote ?? ''), String(body?.body ?? '')); break;
				case 'entry_upvote': await toggleRoundEntryUpvote(db, m.id, Number(body?.entryId ?? 0), v.id); break;
				case 'ask_create': {
					const createdId = await createEmbeddedAsk(db, m.id, v.id, String(body?.prompt ?? ''));
					return livePayload(db, v, m, '', { createdId });
				}
				case 'decision_create': {
					const parsed = typeof body?.target === 'string' && body.target.trim()
						? decodeDecisionTarget(body.target)
						: typeof body?.scope === 'string' && body.scope.trim()
							? { scope: normalizeScope(body.scope), teamId: Number(body?.teamId ?? 0) || null }
							: defaultMeetingDecisionTarget(m);
					const teamId = parsed.scope === 'team' ? (parsed.teamId || m.team_id || null) : null;
					const created = await createDecision(db, v, { title: String(body?.title ?? ''), rule: String(body?.rule ?? ''), scope: parsed.scope, teamId, status: 'proposed', sourceMeetingId: m.id }, env.TIMEZONE);
					return livePayload(db, v, m, `data-hub-block="decision" data-id="${created.id}"`, { createdId: created.id });
				}
				case 'decision_record': {
					const parsed = typeof body?.target === 'string' && body.target.trim()
						? decodeDecisionTarget(body.target)
						: defaultMeetingDecisionTarget(m);
					const teamId = parsed.scope === 'team' ? (parsed.teamId || m.team_id || null) : null;
					const title = String(body?.title ?? '').trim().slice(0, 200);
					const created = await createDecision(db, v, {
						title,
						rule: String(body?.rule ?? ''),
						scope: parsed.scope,
						teamId,
						status: 'active',
						decidedHow: isPresident(v) ? 'president_decision' : 'majority_vote',
						sourceMeetingId: m.id
					}, env.TIMEZONE);
					return json({ id: created.id, status: created.status, title, href: `/decisions/${created.id}` }, noStore);
				}
				case 'decision_update_scope': {
					const parsed = typeof body?.target === 'string' && body.target.trim()
						? decodeDecisionTarget(body.target)
						: { scope: normalizeScope(body?.scope), teamId: Number(body?.teamId ?? 0) || null };
					await updateDecision(db, v, Number(body?.decisionId ?? 0), { scope: parsed.scope, teamId: parsed.teamId });
					break;
				}
				case 'decision_vote': await castDecisionVote(db, v, Number(body?.decisionId ?? 0), String(body?.vote ?? ''), String(body?.reason ?? '')); break;
				case 'decision_confirm': await confirmDecision(db, v, Number(body?.decisionId ?? 0), env.TIMEZONE); break;
				case 'decision_reject': await rejectDecision(db, v, Number(body?.decisionId ?? 0), env.TIMEZONE); break;
				case 'decision_retire': await retireOrVetoDecision(db, v, Number(body?.decisionId ?? 0), String(body?.note ?? '')); break;
				default: return json({ error: 'Unknown action' }, { status: 400 });
			}
		} catch (e) {
			return json({ error: e instanceof Error ? e.message : 'Action failed' }, { status: 400 });
		}
		return livePayload(db, v, m);
	}

	if (ep === 'agenda') {
		if (!canManageLive(v, m)) error(403, 'Forbidden');
		const form = await readForm(request);
		if (typeof form.summary === 'string') {
			const rawSum = form.summary.slice(0, 50_000).trim();
			const cleanSum = isRichHtml(rawSum) ? sanitizeDocHtml(rawSum).slice(0, 50_000) : rawSum;
			await run(db, 'UPDATE meetings SET summary = ? WHERE id = ?', cleanSum, m.id);
			await syncSummaryDecisions(db, v, m, cleanSum, env.TIMEZONE).catch(() => {});
			return wantsJson ? json({ ok: true, summary: cleanSum }) : redirect(303, `${path}?ok=saved#summary`);
		}
		const raw = form.agenda ?? form.body;
		if (typeof raw !== 'string') {
			const title = str(form.title, 400);
			if (!title) return wantsJson ? json({ error: 'missing' }, { status: 400 }) : redirect(303, `${path}?error=missing#agenda`);
			const minutes = id(form.duration), line = `- ${title}${minutes ? ` (~${minutes} min)` : ''}`;
			await run(db, 'UPDATE meetings SET agenda = ? WHERE id = ?', [m.agenda.trim(), line].filter(Boolean).join('\n').slice(0, 50_000), m.id);
			return wantsJson ? json({ ok: true, line, href: path }) : redirect(303, `${path}?ok=saved#agenda`);
		}
		const trimmed = raw.slice(0, 80_000).trim();
		if (isRichHtml(trimmed)) {
			let cleanHtml = sanitizeDocHtml(trimmed).slice(0, 80_000);
			const prevHtml = m.agenda || '', prevBlocks = extractEmbeddedBlocks(prevHtml);
			if (prevBlocks.length) {
				const incoming = new Set(extractEmbeddedBlocks(cleanHtml).map((b) => b.key));
				const missing = prevBlocks.filter((b) => !incoming.has(b.key));
				if (missing.length) {
					const hasSeen = typeof form.seen_blocks === 'string';
					const seenSet = new Set(str(form.seen_blocks, 5000).split(',').filter(Boolean));
					const removedSet = new Set(str(form.removed_blocks, 5000).split(',').filter(Boolean));
					const keep = new Set<string>(), legacy: typeof missing = [];
					for (const blk of missing) {
						if (removedSet.has(blk.key)) continue;
						if (hasSeen) { if (!seenSet.has(blk.key)) keep.add(blk.key); } else legacy.push(blk);
					}
					if (legacy.length) {
						const cutoff = Date.now() - 10 * 60_000;
						const askIds = legacy.filter((b) => b.kind === 'ask').map((b) => b.id);
						const decIds = legacy.filter((b) => b.kind === 'decision').map((b) => b.id);
						const [asks, decs] = await Promise.all([
							askIds.length ? all<{ id: number; created_by: number | null; created_at: string }>(db, `SELECT id, created_by, created_at FROM meeting_rounds WHERE meeting_id = ? AND id IN (${askIds.map(() => '?').join(',')})`, m.id, ...askIds).catch(() => []) : [],
							decIds.length ? all<{ id: number; proposed_by: number | null; created_at: string }>(db, `SELECT id, proposed_by, created_at FROM club_decisions WHERE id IN (${decIds.map(() => '?').join(',')})`, ...decIds).catch(() => []) : []
						]);
						for (const r of asks) if ((r.created_by && r.created_by !== v.id) || Date.parse(r.created_at) >= cutoff) keep.add(`ask:${r.id}`);
						for (const d of decs) if ((d.proposed_by && d.proposed_by !== v.id) || Date.parse(d.created_at) >= cutoff) keep.add(`decision:${d.id}`);
					}
					if (keep.size) cleanHtml = sanitizeDocHtml(preserveEmbeddedBlocks(prevHtml, cleanHtml, keep)).slice(0, 80_000);
				}
			}
			await db.batch([
				db.prepare('UPDATE meetings SET agenda = ? WHERE id = ?').bind(cleanHtml, m.id),
				db.prepare('UPDATE meeting_agenda SET removed = 1 WHERE meeting_id = ? AND removed = 0').bind(m.id),
				...(form.unified_notes === '1' ? [db.prepare("UPDATE meetings SET notes = '' WHERE id = ?").bind(m.id)] : [])
			]);
			if (env.MEETING_ROOMS) {
				await env.MEETING_ROOMS.get(env.MEETING_ROOMS.idFromName(`meeting-${m.id}`))
					.fetch(`https://meeting-room/meeting-${m.id}/live-state`, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ agenda: cleanHtml })
					})
					.catch(() => {});
			}
			return wantsJson ? json({ ok: true, agenda: cleanHtml }) : redirect(303, `${path}?ok=saved#agenda`);
		}
		const [checklist, decisions] = await Promise.all([
			all<ChecklistRow>(db, 'SELECT id, title, done FROM meeting_checklist WHERE meeting_id = ? ORDER BY sort, id', m.id),
			all<DecisionRow>(db, "SELECT id, question, summary, decided_by FROM meeting_decisions WHERE meeting_id = ? ORDER BY summary != '', id", m.id)
		]);
		const { writes } = agendaWrites({
			meetingId: m.id, viewerId: v.id, text: raw.slice(0, 80_000),
			opened: typeof form.base === 'string' ? { base: form.base, checklistIds: parseIds(form.checklist_ids), decisionIds: parseIds(form.decision_ids) } : undefined,
			checklist, decisions, now: nowIso()
		});
		if (form.unified_notes === '1') writes.push({ sql: "UPDATE meetings SET notes = '' WHERE id = ?", params: [m.id] });
		await db.batch(writes.map((w) => db.prepare(w.sql).bind(...w.params)));
		return wantsJson ? json({ ok: true }) : redirect(303, `${path}?ok=saved#agenda`);
	}

	if (ep === 'update') {
		const canEdit = canEditMeeting(v, m);
		if ((m.all_leads && v.role !== 'exec' && !v.leadOf.size) || (meetingTiming(m, env.TIMEZONE).ended && !canEdit)) {
			return wantsJson ? json({ error: 'forbidden' }, { status: 403 }) : redirect(303, withNotice(path, 'error', 'forbidden'));
		}
		const form = await readForm(request), parsedId = Number(form.member_id);
		const targetId = Number.isInteger(parsedId) && parsedId > 0 && canEdit ? parsedId : v.id;
		const rawBody = str(form.body, 15_000), body = isRichHtml(rawBody) ? sanitizeDocHtml(rawBody).slice(0, 15_000) : rawBody;
		if (body) await run(db, `INSERT INTO meeting_updates (meeting_id, member_id, body) VALUES (?, ?, ?) ON CONFLICT (meeting_id, member_id) DO UPDATE SET body = excluded.body, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`, m.id, targetId, body);
		else await run(db, 'DELETE FROM meeting_updates WHERE meeting_id = ? AND member_id = ?', m.id, targetId);
		return wantsJson ? json({ ok: true }) : redirect(303, withNotice(path, 'ok', 'update-saved') + '#updates');
	}

	if (ep === 'actions') {
		if (!canEditMeeting(v, m)) error(404, 'Not found');
		const form = await readForm(request), titles = list(form.title), assignees = list(form.assignee), dues = list(form.due);
		const fail = (code: string) => (wantsJson ? json({ error: code }, { status: 400 }) : redirect(303, `${path}?error=${code}#actions`));
		const rows: { title: string; assignee: number; due: string }[] = [];
		for (let i = 0; i < titles.length; i++) {
			const assignee = id(assignees[i]);
			if (!titles[i] && !assignee) continue;
			if (!titles[i] || !assignee) return fail('missing');
			if (!isDate(dues[i])) return fail('date');
			rows.push({ title: titles[i].slice(0, 200), assignee, due: dues[i] });
		}
		if (!rows.length) return fail('missing');
		const teamIds = meetingTeams(m).map((t) => t.id);
		const onTeams = await all<{ team_id: number; member_id: number }>(db, 'SELECT team_id, member_id FROM team_members WHERE member_id IN (SELECT value FROM json_each(?))', JSON.stringify(rows.map((r) => r.assignee)));
		const mayFile = (t: number) => isExec(v) || v.leadOf.has(t);
		const teamFor = (who: number) => teamIds.find((t) => mayFile(t) && onTeams.some((x) => x.member_id === who && x.team_id === t)) ?? teamIds.find(mayFile) ?? m.team_id;
		const createdIds: number[] = [], created: { id: number; title: string; assignee_id: number; due_date: string }[] = [];
		for (const row of rows) {
			const res = await createTasks(env, v, { title: row.title, details: '', assignees: [row.assignee], due: row.due, teamId: teamFor(row.assignee), meetingId: m.id });
			if ('error' in res) return fail(res.error);
			createdIds.push(...res.ids);
			for (const tid of res.ids) created.push({ id: tid, title: row.title, assignee_id: row.assignee, due_date: row.due });
		}
		await notifyAssigned(env, v, createdIds);
		if (wantsJson) {
			const names = new Map((await all<{ id: number; name: string }>(db, 'SELECT id, name FROM members WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(created.map((c) => c.assignee_id)))).map((r) => [r.id, r.name]));
			return json({ ok: true, tasks: created.map((c) => ({ ...c, assignee_name: names.get(c.assignee_id) ?? '', href: `/tasks/${c.id}` })) });
		}
		redirect(303, `${path}?ok=assigned#actions`);
	}

	if (ep === 'files') {
		if (tooBig(request)) redirect(303, `${path}?error=file#files`);
		const form = await readForm(request), agenda = id(form.agenda), displayName = str(form.name, 200);
		const item = agenda === null ? null : await first<Agenda>(db, 'SELECT * FROM meeting_agenda WHERE id = ? AND meeting_id = ? AND removed = 0', agenda, m.id);
		if ((agenda !== null && !item) || !canWrite(v, item ? item.author_id : v.id)) error(404, 'Not found');
		if (agenda === null && !displayName) redirect(303, `${path}?error=missing#files`);
		const files = await attachmentFiles(form.file);
		if (!files?.length || (agenda === null && files.length !== 1)) redirect(303, `${path}?error=file#files`);
		const total = files.reduce((s, f) => s + f.bytes.byteLength, 0), firstId = crypto.randomUUID(), writes: D1PreparedStatement[] = [];
		for (const [idx, file] of files.entries()) {
			const fid = idx === 0 ? firstId : crypto.randomUUID();
			writes.push(
				db.prepare(`INSERT INTO meeting_attachments (id, meeting_id, agenda_id, original_meeting_id, original_agenda_id, author_id, name, media_type, size, created_at, display_name) SELECT ?1, ?2, ?3, ?2, ?3, ?4, ?5, ?6, ?7, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?10 WHERE (?3 IS NULL OR EXISTS (SELECT 1 FROM meeting_agenda WHERE id = ?3 AND meeting_id = ?2 AND removed = 0)) AND (?11 = 0 OR EXISTS (SELECT 1 FROM meeting_attachments WHERE id = ?12)) AND (?11 != 0 OR ((SELECT COALESCE(SUM(size), 0) FROM meeting_attachments WHERE meeting_id = ?2) + ?13 <= ?8 AND (SELECT COALESCE(SUM(size), 0) FROM meeting_attachments) + ?13 <= ?9))`)
					.bind(fid, m.id, agenda, v.id, file.name, file.type, file.bytes.byteLength, MEETING_FILE_BUDGET, TOTAL_FILE_BUDGET, displayName || null, idx, firstId, total)
			);
			for (let off = 0; off < file.bytes.byteLength; off += FILE_PART) {
				writes.push(db.prepare('INSERT INTO meeting_attachment_chunks (file_id, part, data) SELECT ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM meeting_attachments WHERE id = ?1)').bind(fid, off / FILE_PART, file.bytes.slice(off, off + FILE_PART)));
			}
		}
		const [res] = await db.batch(writes);
		if (res.meta.changes) redirect(303, `${path}?ok=saved#files`);
		const stale = agenda !== null && !(await first(db, 'SELECT 1 FROM meeting_agenda WHERE id = ? AND meeting_id = ? AND removed = 0', agenda, m.id));
		redirect(303, `${path}?error=${stale ? 'stale' : 'file-space'}#files`);
	}

	error(404, 'Not found');
};
