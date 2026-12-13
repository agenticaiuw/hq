import { redirect } from '@sveltejs/kit';
import { isExec } from '$lib/perm';
import { listGithubCommits, listGithubFiles, listGithubRepos, readGithubFile, readGithubReadme, syncGithubOrg } from '$lib/server/archive';
import { listGithubItems, loadIntegrationsConfig, loadIntegrationsStatus } from '$lib/server/integrations';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, locals: { env, viewer: v } }) => {
	const exec = isExec(v);
	const [repos, cfg, status] = await Promise.all([
		listGithubRepos(env.DB, { includePrivate: exec, includeReadme: false }),
		loadIntegrationsConfig(env.DB),
		loadIntegrationsStatus(env.DB)
	]);
	const reqRepo = (url.searchParams.get('repo') ?? '').trim();
	const activeRepoBase = repos.find((r) => r.full_name.toLowerCase() === reqRepo.toLowerCase()) ?? repos[0] ?? null;
	const tabParam = (url.searchParams.get('tab') ?? 'code').trim();
	const tab = tabParam === 'commits' || tabParam === 'prs' ? tabParam : 'code';
	const filePath = (url.searchParams.get('path') ?? '').trim();
	const q = (url.searchParams.get('q') ?? '').trim();

	const [files, commits, items, openFile, readme] = await Promise.all([
		activeRepoBase && tab === 'code' ? listGithubFiles(env.DB, activeRepoBase.full_name, q || undefined, 400, exec) : Promise.resolve([]),
		activeRepoBase && tab === 'commits' ? listGithubCommits(env.DB, { repo: activeRepoBase.full_name, limit: 40, includePrivate: exec }) : Promise.resolve([]),
		tab === 'prs' ? listGithubItems(env.DB, { repo: activeRepoBase?.full_name, limit: 50, includePrivate: exec }) : Promise.resolve([]),
		activeRepoBase && filePath ? readGithubFile(env, activeRepoBase.full_name, filePath, exec) : Promise.resolve(null),
		activeRepoBase && tab === 'code' && !filePath ? readGithubReadme(env.DB, activeRepoBase.full_name) : Promise.resolve('')
	]);
	const activeRepo = activeRepoBase ? { ...activeRepoBase, readme } : null;

	return {
		title: 'GitHub',
		active: 'github' as const,
		zone: env.TIMEZONE,
		org: cfg.github_org || 'agenticaiuw',
		repos,
		activeRepo,
		tab,
		q,
		files,
		commits,
		items,
		openFile,
		status: {
			summary: status.github_org_summary || status.github_summary || '',
			syncedAt: status.github_org_synced_at || status.github_synced_at || ''
		},
		canSync: isExec(v)
	};
};

export const actions: Actions = {
	sync: async ({ locals: { env, viewer: v } }) => {
		if (!isExec(v)) redirect(303, '/github?error=forbidden');
		const res = await syncGithubOrg(env, { force: true, maxFilesPerRun: 120 });
		redirect(303, `/github?${res.ok ? 'ok=github-synced' : 'error=sync-failed'}`);
	}
};
