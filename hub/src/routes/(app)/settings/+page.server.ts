import { redirect } from '@sveltejs/kit';
import { isExec, isOwner } from '$lib/perm';
import { all, memberById, run } from '$lib/server/db';
import { readForm, str } from '$lib/server/form';
import { syncGithubOrg, triggerDiscordArchiveBackfill } from '$lib/server/archive';
import {
	isDiscordWebhookUrl,
	loadIntegrationsConfig,
	loadIntegrationsStatus,
	maskWebhookUrl,
	normalizeGithubRepos,
	saveIntegrationsConfig,
	syncDiscordRoles,
	syncDiscordRolesQuietly,
	syncGithubRepos
} from '$lib/server/integrations';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals: { env, viewer } }) => {
	const exec = isExec(viewer);
	const [me, cfg, status, projectTeams] = await Promise.all([
		memberById(env.DB, viewer.id),
		exec ? loadIntegrationsConfig(env.DB) : Promise.resolve(null),
		exec ? loadIntegrationsStatus(env.DB) : Promise.resolve(null),
		exec ? all<{ id: number; name: string }>(env.DB, "SELECT id, name FROM teams WHERE archived = 0 AND kind = 'project' ORDER BY name COLLATE NOCASE") : Promise.resolve([])
	]);
	return {
		title: 'Settings',
		active: 'settings' as const,
		zone: env.TIMEZONE,
		appUrl: env.APP_URL,
		profile: {
			name: me?.name ?? viewer.name,
			email: me?.email ?? viewer.email,
			major: me?.major ?? '',
			discord: me?.discord ?? '',
			github: me?.github ?? '',
			available_hours: me?.available_hours ?? null
		},
		integrations: exec && cfg
			? {
					badger_url: cfg.badger_url,
					hasBadgerEnvUrl: !!env.BADGER_URL,
					hasBadgerToken: !!env.BADGER_TOKEN,
					hasGithubWebhookSecret: !!env.GITHUB_WEBHOOK_SECRET,
					discord_exec_role: cfg.discord_exec_role,
					discord_lead_role: cfg.discord_lead_role,
					discord_member_role: cfg.discord_member_role,
					team_roles: cfg.team_roles,
					club_webhook_masked: maskWebhookUrl(cfg.discord_announcements_webhook),
					team_webhooks_masked: Object.fromEntries(
						Object.entries(cfg.team_webhooks).map(([k, u]) => [k, maskWebhookUrl(u)])
					),
					github_org: cfg.github_org,
					github_repos: cfg.github_repos.join(', '),
					status: status ?? {},
					teams: projectTeams
				}
			: null
	};
};

export const actions: Actions = {
	profile: async ({ request, locals: { env, viewer } }) => {
		const me = await memberById(env.DB, viewer.id);
		const form = await readForm(request);
		const name = str(form.name, 100);
		if (!name) redirect(303, '/settings?error=missing');
		const github = str(form.github, 100)
			.replace(/^@|^https?:\/\/(www\.)?github\.com\//i, '')
			.replace(/\/.*$/, '');
		if (github && !/^[A-Za-z0-9-]{1,39}$/.test(github)) redirect(303, '/settings?error=github');
		const rawHours = str(form.available_hours, 10);
		let availableHours: number | null = null;
		if (rawHours !== '') {
			const n = Number(rawHours);
			if (!Number.isFinite(n) || n < 0 || n > 168) redirect(303, '/settings?error=missing');
			availableHours = Math.round(n * 2) / 2;
		}
		const discord = str(form.discord, 100).trim();
		if (discord) {
			const norm = (s: string) => s.trim().toLowerCase().replace(/^@/, '').replace(/\s*\(.*\)$/, '').replace(/#\d{1,4}$/, '');
			const want = norm(discord);
			const others = await all<{ id: number; discord: string }>(env.DB, "SELECT id, discord FROM members WHERE active = 1 AND id != ? AND trim(COALESCE(discord, '')) != ''", viewer.id);
			if (others.some((o) => o.discord.trim() === discord || (want && norm(o.discord) === want))) {
				redirect(303, '/settings?error=exists');
			}
		}
		await run(
			env.DB,
			'UPDATE members SET name = ?, major = ?, discord = ?, github = ?, available_hours = ? WHERE id = ?',
			name,
			str(form.major, 120),
			discord,
			github,
			availableHours,
			viewer.id
		);
		if (discord !== (me?.discord ?? '')) await syncDiscordRolesQuietly(env, viewer.id);
		redirect(303, '/settings?ok=saved');
	},
	saveIntegrations: async ({ request, locals: { env, viewer } }) => {
		if (!isExec(viewer)) redirect(303, '/settings?error=forbidden');
		const cur = await loadIntegrationsConfig(env.DB);
		const form = await readForm(request);
		const teams = await all<{ id: number }>(env.DB, "SELECT id FROM teams WHERE archived = 0 AND kind = 'project'");

		const nextClubHookRaw = str(form.discord_announcements_webhook, 400);
		const clearClubHook = str(form.clear_club_webhook) === '1';
		const discord_announcements_webhook = clearClubHook
			? ''
			: nextClubHookRaw
				? isDiscordWebhookUrl(nextClubHookRaw)
					? nextClubHookRaw
					: cur.discord_announcements_webhook
				: cur.discord_announcements_webhook;

		const team_roles: Record<string, string> = {};
		const team_webhooks: Record<string, string> = {};
		for (const t of teams) {
			const k = String(t.id);
			const roleVal = str(form[`team_role_${k}`], 80);
			if (roleVal) team_roles[k] = roleVal;
			const clearTeam = str(form[`clear_team_webhook_${k}`]) === '1';
			const hookVal = str(form[`team_webhook_${k}`], 400);
			if (!clearTeam) {
				if (hookVal && isDiscordWebhookUrl(hookVal)) team_webhooks[k] = hookVal;
				else if (!hookVal && cur.team_webhooks[k]) team_webhooks[k] = cur.team_webhooks[k];
			}
		}

		const badgerRaw = isOwner(viewer) && form.badger_url !== undefined ? str(form.badger_url, 300) : cur.badger_url;
		await saveIntegrationsConfig(env.DB, {
			badger_url: badgerRaw,
			discord_exec_role: str(form.discord_exec_role, 80),
			discord_lead_role: str(form.discord_lead_role, 80),
			discord_member_role: str(form.discord_member_role, 80),
			team_roles,
			discord_announcements_webhook,
			team_webhooks,
			github_org: str(form.github_org, 80) || 'agenticaiuw',
			github_repos: normalizeGithubRepos(str(form.github_repos, 1000))
		});
		redirect(303, '/settings?ok=saved#integrations');
	},
	syncDiscord: async ({ locals: { env, viewer } }) => {
		if (!isExec(viewer)) redirect(303, '/settings?error=forbidden');
		const res = await syncDiscordRoles(env);
		redirect(303, `/settings?${res.ok ? 'ok=discord-synced' : 'error=sync-failed'}#integrations`);
	},
	syncDiscordArchive: async ({ locals: { env, viewer } }) => {
		if (!isExec(viewer)) redirect(303, '/settings?error=forbidden');
		const res = await triggerDiscordArchiveBackfill(env, { force: false });
		redirect(303, `/settings?${res.ok ? 'ok=discord-archive-started' : 'error=sync-failed'}#integrations`);
	},
	syncGithub: async ({ locals: { env, viewer } }) => {
		if (!isExec(viewer)) redirect(303, '/settings?error=forbidden');
		const [itemsRes, orgRes] = await Promise.all([
			syncGithubRepos(env, { force: true }),
			syncGithubOrg(env, { force: true, maxFilesPerRun: 100 })
		]);
		redirect(303, `/settings?${itemsRes.ok || orgRes.ok ? 'ok=github-synced' : 'error=sync-failed'}#integrations`);
	}
};
