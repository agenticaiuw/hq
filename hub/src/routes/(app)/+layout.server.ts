import { canRunBusiness, isExec } from '$lib/perm';
import { TASK_COUNT } from '$lib/server/db';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async ({ locals: { viewer, env } }) => {
	const exec = isExec(viewer);
	const biz = canRunBusiness(viewer);
	type TeamRow = { id: number; name: string; kind: 'exec' | 'project'; is_mine: number };
	const stmts: D1PreparedStatement[] = [
		env.DB.prepare(
			`SELECT
				(SELECT ${TASK_COUNT} FROM tasks t WHERE t.assignee_id = ?1 AND t.status = 'open') +
				(SELECT COUNT(*) FROM board_tasks b WHERE b.status IN ('open', 'in_progress')
				 AND EXISTS (SELECT 1 FROM board_task_recipients r WHERE r.task_id = b.id AND r.member_id = ?1)) AS n`
		).bind(viewer.id),
		env.DB.prepare(
			`SELECT DISTINCT t.id, t.name, t.kind,
				CASE WHEN tm.member_id IS NOT NULL OR (?2 = 1 AND t.kind = 'exec') THEN 1 ELSE 0 END AS is_mine
			 FROM teams t
			 LEFT JOIN team_members tm ON tm.team_id = t.id AND tm.member_id = ?1
			 LEFT JOIN kb_pages p ON p.team_id = t.id AND p.removed_at = ''
			 WHERE t.archived = 0 AND (t.kind != 'exec' OR ?2 = 1)
			 ORDER BY CASE WHEN t.kind = 'exec' THEN 0 ELSE 1 END, COALESCE(p.sort, 999999), t.name COLLATE NOCASE`
		).bind(viewer.id, exec ? 1 : 0),
		env.DB.prepare(`SELECT json_extract(body, '$.terminology.hubLabel') AS label FROM kb_structure_revisions ORDER BY id DESC LIMIT 1`)
	];
	if (biz) stmts.push(env.DB.prepare("SELECT COUNT(*) AS n FROM inbox_threads WHERE status = 'open' AND merged_into IS NULL"));

	let openWork = 0, teamRows: TeamRow[] = [], kbLabel = 'Knowledge base', unread = 0;
	try {
		const res = await env.DB.batch(stmts);
		openWork = Number((res[0]?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
		teamRows = (res[1]?.results ?? []) as TeamRow[];
		const rawLabel = (res[2]?.results?.[0] as { label?: unknown } | undefined)?.label;
		if (typeof rawLabel === 'string' && rawLabel.trim()) kbLabel = rawLabel.trim().slice(0, 60);
		if (biz) unread = Number((res[3]?.results?.[0] as { n?: number } | undefined)?.n ?? 0);
	} catch {
		// Fallback for older test schemas without kb_structure_revisions or inbox_threads
		teamRows = (await env.DB.prepare(
			`SELECT DISTINCT t.id, t.name, t.kind,
				CASE WHEN tm.member_id IS NOT NULL OR (?2 = 1 AND t.kind = 'exec') THEN 1 ELSE 0 END AS is_mine
			 FROM teams t LEFT JOIN team_members tm ON tm.team_id = t.id AND tm.member_id = ?1
			 WHERE t.archived = 0 AND (t.kind != 'exec' OR ?2 = 1)
			 ORDER BY CASE WHEN t.kind = 'exec' THEN 0 ELSE 1 END, t.name COLLATE NOCASE`
		).bind(viewer.id, exec ? 1 : 0).all<TeamRow>().catch(() => ({ results: [] }))).results;
	}
	const allTeams = teamRows.map(({ id, name, kind }) => ({ id, name, kind }));
	const myTeams = teamRows.filter((t) => t.is_mine === 1).map(({ id, name, kind }) => ({ id, name, kind }));
	return {
		viewer,
		unread,
		openWork,
		myTeams,
		// All Leads = execs + active leads of non-archived teams (identical to all_lead_attendees view).
		allLeads: exec || viewer.leadOf.size > 0,
		allTeams,
		kbLabel
	};
};
