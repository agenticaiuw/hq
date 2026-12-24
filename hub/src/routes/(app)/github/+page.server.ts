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
		activeRepoBase && tab === 'code'
			? listGithubFiles(env.DB, activeRepoBase.full_name, q || undefined, 2000, exec, false)
			: Promise.resolve([]),
		activeRepoBase && tab === 'commits'
			? listGithubCommits(env.DB, { repo: activeRepoBase.full_name, limit: 50, includePrivate: exec })
			: Promise.resolve([]),
		tab === 'prs'
			? listGithubItems(env.DB, { repo: activeRepoBase?.full_name, limit: 60, includePrivate: exec })
			: Promise.resolve([]),
		activeRepoBase && filePath ? readGithubFile(env, activeRepoBase.full_name, filePath, exec) : Promise.resolve(null),
		activeRepoBase && tab === 'code' && !filePath ? readGithubReadme(env.DB, activeRepoBase.full_name) : Promise.resolve('')
	]);
	const activeRepo = activeRepoBase ? { ...activeRepoBase, readme } : null;

	const syncState = (url.searchParams.get('sync') ?? '').trim();
	const syncMsg = (url.searchParams.get('msg') ?? '').trim();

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
		syncState,
		syncMsg,
		status: {
			summary: status.github_org_summary || status.github_summary || '',
			syncedAt: status.github_org_synced_at || status.github_synced_at || ''
		},
		canSync: isExec(v)
	};
};

export const actions: Actions = {
	sync: async ({ request, locals: { env, viewer: v } }) => {
		const fd = await request.formData().catch(() => new FormData());
		const repo = String(fd.get('repo') ?? '').trim();
		const tab = String(fd.get('tab') ?? '').trim();
		const path = String(fd.get('path') ?? '').trim();

		const params = new URLSearchParams();
		if (repo) params.set('repo', repo);
		if (tab === 'commits' || tab === 'prs' || tab === 'code') params.set('tab', tab);
		if (path && tab === 'code') params.set('path', path);

		if (!isExec(v)) {
			params.set('sync', 'err');
			params.set('msg', 'Only exec members can trigger an org sync.');
			redirect(303, `/github?${params.toString()}`);
		}

		const res = await syncGithubOrg(env, {
			force: true,
			priorityRepo: repo || undefined,
			maxFilesPerRun: 120
		});
		if (res.ok && res.errors.length === 0) {
			params.set('sync', 'ok');
			params.set('msg', `Synced ${res.repos} repos (${res.commits} recent commits, ${res.filesCached} new files cached).`);
		} else if (res.ok) {
			params.set('sync', 'warn');
			params.set('msg', `Synced with notes: ${res.errors.slice(0, 2).join('; ')}`);
		} else {
			params.set('sync', 'err');
			params.set('msg', res.errors[0] || 'GitHub sync failed.');
		}
		redirect(303, `/github?${params.toString()}`);
	}
};
