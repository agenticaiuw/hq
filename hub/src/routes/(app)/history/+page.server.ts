import { error, fail, redirect } from '@sveltejs/kit';
import { formatDate } from '$lib/dates';
import { labelFor, listRecentHistory, restoreOutreachSnapshot, type EditHistoryRow, type HistoryLabel, type OutreachSnapshot, type Ref, type RefType } from '$lib/server/history';
import { isExec } from '$lib/perm';
import { all, first } from '$lib/server/db';
import { OUTREACH_LABEL } from '$lib/ui';
import type { Actions, PageServerLoad } from './$types';

export type HistoryEntry = {
	uid: string; source: 'edit_history' | 'kb_revisions'; history_id: number;
	category: 'outreach' | 'knowledge' | 'meeting' | 'task' | 'other';
	badge: string; action: string; summary: string; href: string; editor_name: string;
	created_at: string; restorable: boolean; meta: string; payloadPreview: string;
};

type KbRevRow = { id: number; page_id: number | null; public_key: string | null; social_post_id: number | null; note: string | null; edited_at: string; slug: string | null; title: string | null; site_title: string | null; editor_name: string | null };

const NAMES: Record<RefType, string> = {
	task: 'SELECT id, title AS name FROM tasks', board_task: 'SELECT id, title AS name FROM board_tasks',
	meeting: 'SELECT id, title AS name, date FROM meetings', team: 'SELECT id, name FROM teams',
	person: 'SELECT id, name FROM members', email: 'SELECT id, subject AS name FROM inbox_threads'
};
const CATS: Record<string, [HistoryEntry['category'], string]> = {
	outreach: ['outreach', OUTREACH_LABEL], meeting: ['meeting', 'Meeting'], task: ['task', 'Task'], board_task: ['task', 'Task'],
	team: ['other', 'Team'], person: ['other', 'People'], email: ['other', 'Email'], file: ['other', 'Files'],
	form: ['other', 'Form'], site: ['other', 'Website'], settings: ['other', 'Account'], availability: ['other', 'Account'], connect: ['other', 'Account']
};
const LINKS: Record<string, [string, boolean]> = {
	outreach: ['/outreach/', true], meeting: ['/meetings/', true], task: ['/tasks/', true],
	board_task: ['/board-tasks/', false], team: ['/teams/', false], person: ['/people/', true], email: ['/email/', true]
};

const toSortMs = (ts: string) => (ts ? Date.parse(ts.includes('T') ? ts : `${ts.replace(' ', 'T')}Z`) || 0 : 0);
const entityLink = (type: string, id: string) => {
	const cfg = LINKS[type];
	return cfg && id && id !== 'all' && (!cfg[1] || /^\d+$/.test(id)) ? `${cfg[0]}${id}` : '';
};
const parseObj = (raw: string): Record<string, unknown> => {
	try { const o = JSON.parse(raw || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; }
	catch { return {}; }
};

async function namesFor(db: D1Database, refs: Ref[]): Promise<Map<string, string>> {
	const ids = new Map<RefType, Set<string>>();
	for (const r of refs) ids.set(r.type, (ids.get(r.type) ?? new Set()).add(r.id));
	const out = new Map<string, string>();
	await Promise.all([...ids].map(async ([type, set]) => {
		const rows = await all<{ id: number | string; name: string; date?: string }>(db, `${NAMES[type]} WHERE CAST(id AS TEXT) IN (SELECT value FROM json_each(?))`, JSON.stringify([...set])).catch(() => []);
		for (const r of rows) out.set(`${type}:${r.id}`, r.date ? `${r.name} (${formatDate(r.date)})` : r.name);
	}));
	return out;
}

function outreachMeta(raw: string): string {
	try {
		const s = JSON.parse(raw) as OutreachSnapshot;
		if (!s?.row) return '';
		const parts = [
			[(s.links ?? []).filter((l) => l.kind === 'email').length, 'email', 'emails'],
			[(s.links ?? []).filter((l) => l.kind === 'file').length, 'file', 'files'],
			[(s.people ?? []).length, 'person', 'people'],
			[(s.requests ?? []).length, 'request', 'requests']
		].filter(([n]) => Number(n) > 0).map(([n, a, b]) => `${n} ${n === 1 ? a : b}`);
		return parts.length ? `Snapshot: ${parts.join(' · ')}` : '';
	} catch { return ''; }
}

export const load: PageServerLoad = async ({ locals: { env, viewer } }) => {
	if (!isExec(viewer!)) error(403, 'Execs only');
	const [edits, kbRevs] = await Promise.all([
		listRecentHistory(env.DB, 150),
		all<KbRevRow>(
			env.DB,
			`SELECT r.id, r.page_id, r.public_key, r.social_post_id, r.note, r.edited_at, p.slug, p.title, wp.title AS site_title, m.name AS editor_name
			 FROM kb_revisions r LEFT JOIN kb_pages p ON p.id = r.page_id LEFT JOIN kb_website_fields wf ON wf.section = r.public_key
			 LEFT JOIN kb_pages wp ON wp.id = wf.page_id LEFT JOIN members m ON m.id = r.edited_by ORDER BY r.id DESC LIMIT 60`
		).catch(() => [] as KbRevRow[])
	]);

	const labels = new Map<number, HistoryLabel>();
	for (const e of edits) { const l = labelFor(e.summary, parseObj(e.after_json)); if (l) labels.set(e.id, l); }
	const names = await namesFor(env.DB, [...labels.values()].flatMap((l) => [l.of, l.about]).filter((r): r is Ref => !!r));
	const nameOf = (r?: Ref) => (r ? (names.get(`${r.type}:${r.id}`) ?? '') : '');

	const entries: HistoryEntry[] = [
		...edits.map((e: EditHistoryRow) => {
			const [category, badge] = CATS[e.entity_type] ?? ['other', 'Hub'];
			const label = labels.get(e.id);
			const named = label ? label.name || nameOf(label.of) : '';
			const payloadPreview = label
				? [...new Set([nameOf(label.about), label.detail].filter(Boolean))].join(' · ')
				: e.entity_type === 'outreach'
					? ''
					: Object.entries(parseObj(e.after_json || e.before_json)).filter(([, v]) => v !== '' && v != null).slice(0, 8).map(([k, v]) => `${k}: ${String(v).slice(0, 120)}`).join(' · ');
			return {
				uid: `eh-${e.id}`, source: 'edit_history' as const, history_id: e.id, category, badge, action: e.action,
				summary: label ? (named ? `${label.text}: ${named}` : label.text) : e.summary || `${e.entity_type} ${e.action}`,
				href: entityLink(e.entity_type, e.entity_id), editor_name: e.editor_name || 'Member', created_at: e.created_at,
				restorable: e.entity_type === 'outreach' && !!e.before_json && /^\d+$/.test(e.entity_id),
				meta: e.entity_type === 'outreach' ? outreachMeta(e.before_json || e.after_json) : '',
				payloadPreview
			};
		}),
		...kbRevs.map((r) => {
			const isSite = !!r.public_key, isSocial = !!r.social_post_id;
			const base = isSite ? r.site_title || r.public_key!.replace(/^./, (c) => c.toUpperCase()) : isSocial ? `Social post #${r.social_post_id}` : r.title || r.slug || (r.page_id ? `Knowledge page #${r.page_id}` : 'Knowledge base');
			return {
				uid: `kb-${r.id}`, source: 'kb_revisions' as const, history_id: r.id, category: 'knowledge' as const,
				badge: isSite ? 'Website' : isSocial ? 'Social' : 'Knowledge base', action: 'revision',
				summary: r.note ? `${base} — ${r.note}` : `Edited ${base}`,
				href: isSite ? '/site' : r.slug ? `/handbook/${r.slug}` : '/handbook',
				editor_name: r.editor_name || 'Member', created_at: r.edited_at, restorable: false,
				meta: r.slug && !isSite && !isSocial ? 'Open page to restore revisions' : '', payloadPreview: ''
			};
		})
	].sort((a, b) => toSortMs(b.created_at) - toSortMs(a.created_at));

	return { title: 'Edit history', active: 'history' as const, zone: env.TIMEZONE, entries };
};

export const actions: Actions = {
	restoreOutreach: async ({ locals: { env, viewer }, request }) => {
		if (!isExec(viewer!)) error(403, 'Execs only');
		const historyId = Number((await request.formData()).get('history_id'));
		if (!Number.isInteger(historyId) || historyId <= 0) return fail(400, { error: 'Invalid history entry.' });
		const rec = await first<{ entity_id: string; before_json: string }>(env.DB, "SELECT entity_id, before_json FROM edit_history WHERE id = ? AND entity_type = 'outreach'", historyId);
		if (!rec?.before_json || !/^\d+$/.test(rec.entity_id)) return fail(404, { error: 'No snapshot found.' });
		let snap: OutreachSnapshot;
		try { snap = JSON.parse(rec.before_json) as OutreachSnapshot; } catch { return fail(400, { error: 'Saved snapshot could not be read.' }); }
		if (!(await restoreOutreachSnapshot(env.DB, Number(rec.entity_id), snap, viewer!))) return fail(400, { error: 'Could not restore snapshot.' });
		redirect(303, `/outreach/${rec.entity_id}?ok=saved`);
	}
};
