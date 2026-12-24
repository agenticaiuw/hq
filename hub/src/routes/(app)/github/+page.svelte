<script lang="ts">
	import { enhance } from '$app/forms';
	import Markdown from '$lib/components/Markdown.svelte';
	import PageHead from '$lib/components/PageHead.svelte';
	import { formatTimestamp } from '$lib/dates';
	import { ancestorDirs, buildGithubTree, splitFilePath, type GithubTreeNode } from '$lib/github-tree';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const repo = $derived(data.activeRepo);
	const baseHref = $derived(repo ? `/github?repo=${encodeURIComponent(repo.full_name)}` : '/github');

	let syncing = $state(false);
	let localFilter = $state(data.q ?? '');
	let lastRepoKey = $state(data.activeRepo?.full_name ?? '');
	let expandedDirs = $state<Record<string, boolean>>({});

	// Keep localFilter synced when server query changes (e.g., navigation or Enter submit).
	$effect(() => {
		localFilter = data.q ?? '';
	});

	// Reset expanded folders when switching repos, and auto-expand ancestors of the opened file.
	$effect(() => {
		const repoName = data.activeRepo?.full_name ?? '';
		const openPath = data.openFile?.file.path ?? '';
		if (repoName !== lastRepoKey) {
			lastRepoKey = repoName;
			const next: Record<string, boolean> = {};
			for (const d of ancestorDirs(openPath)) next[d] = true;
			expandedDirs = next;
		} else if (openPath) {
			const needed = ancestorDirs(openPath);
			if (needed.some((d) => !expandedDirs[d])) {
				const next = { ...expandedDirs };
				for (const d of needed) next[d] = true;
				expandedDirs = next;
			}
		}
	});

	const tree = $derived(buildGithubTree(data.files));
	const filterTerm = $derived(localFilter.trim().toLowerCase());
	const isFiltering = $derived(filterTerm.length > 0 || (data.q ?? '').trim().length > 0);
	const filteredFiles = $derived(
		filterTerm
			? data.files.filter((f) => f.path.toLowerCase().includes(filterTerm))
			: data.files
	);

	const breadcrumbs = $derived.by(() => {
		const p = data.openFile?.file.path ?? '';
		if (!p) return [];
		const parts = p.split('/').filter(Boolean);
		return parts.map((name, i) => ({
			name,
			path: parts.slice(0, i + 1).join('/'),
			isFile: i === parts.length - 1
		}));
	});

	function toggleDir(path: string) {
		expandedDirs = { ...expandedDirs, [path]: !expandedDirs[path] };
	}

	function revealDir(dirPath: string) {
		const next = { ...expandedDirs };
		const parts = dirPath.split('/').filter(Boolean);
		for (let i = 0; i < parts.length; i++) {
			next[parts.slice(0, i + 1).join('/')] = true;
		}
		expandedDirs = next;
		localFilter = '';
	}
</script>

{#snippet treeNodes(nodes: GithubTreeNode[], depth: number)}
	{#each nodes as node (node.kind === 'dir' ? `d:${node.path}` : `f:${node.path}`)}
		{#if node.kind === 'dir'}
			{@const isOpen = !!expandedDirs[node.path]}
			<li class="gh-tree-item">
				<button
					type="button"
					class="gh-dir-btn"
					class:open={isOpen}
					style="--depth: {depth}"
					aria-expanded={isOpen}
					title={node.path}
					onclick={() => toggleDir(node.path)}
				>
					<svg class="gh-chev" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
						<path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
					</svg>
					<svg class="gh-ico gh-ico-folder" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
						<path d="M1.75 3.5A1.25 1.25 0 0 1 3 2.25h3.1c.38 0 .74.18.97.48l.68.9h5.25A1.25 1.25 0 0 1 14.25 4.88v7.37A1.25 1.25 0 0 1 13 13.5H3a1.25 1.25 0 0 1-1.25-1.25V3.5Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
					</svg>
					<span class="gh-node-name">{node.name}</span>
					<span class="gh-node-count">{node.fileCount}</span>
				</button>
				{#if isOpen}
					<ul class="gh-tree-list">
						{@render treeNodes(node.children, depth + 1)}
					</ul>
				{/if}
			</li>
		{:else}
			<li class="gh-tree-item">
				<a
					href="{baseHref}&tab=code&path={encodeURIComponent(node.path)}"
					class="gh-file-link"
					class:active={data.openFile?.file.path === node.path}
					style="--depth: {depth}"
					title={node.path}
				>
					<svg class="gh-ico gh-ico-file" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
						<path d="M4 2.25h5.25L12.5 5.5v8.25H4V2.25Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
						<path d="M9.25 2.25V5.5h3.25" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
					</svg>
					<span class="gh-node-name">{node.name}</span>
				</a>
			</li>
		{/if}
	{/each}
{/snippet}

<PageHead title="GitHub">
	{#snippet actions()}
		<a class="btn small" href="https://github.com/{encodeURIComponent(data.org)}" target="_blank" rel="noopener noreferrer">Open GitHub ↗</a>
		{#if data.canSync}
			<form
				method="post"
				action="?/sync"
				use:enhance={() => {
					syncing = true;
					return async ({ update }) => {
						await update();
						syncing = false;
					};
				}}
			>
				{#if repo}<input type="hidden" name="repo" value={repo.full_name} />{/if}
				<input type="hidden" name="tab" value={data.tab} />
				{#if data.openFile}<input type="hidden" name="path" value={data.openFile.file.path} />{/if}
				<button class="btn small primary" disabled={syncing}>{syncing ? 'Syncing…' : 'Sync org'}</button>
			</form>
		{/if}
	{/snippet}
</PageHead>

<div class="gh-org-meta">
	<span class="gh-org-name">{data.org}</span>
	{#if data.repos.length}
		<span>{data.repos.length} {data.repos.length === 1 ? 'repo' : 'repos'}</span>
	{/if}
	{#if data.status.syncedAt}
		<span>Last synced {formatTimestamp(data.status.syncedAt, data.zone)}</span>
	{/if}
</div>

{#if data.syncState && data.syncMsg}
	<div class="gh-sync-banner" class:is-err={data.syncState === 'err'} class:is-warn={data.syncState === 'warn'} role="status">
		<span>{data.syncMsg}</span>
	</div>
{/if}

{#if data.repos.length === 0}
	<div class="card stack" style="max-width: 42rem;">
		<p style="margin: 0;">No repositories synced from <b>github.com/{data.org}</b> yet.</p>
		{#if data.canSync}
			<form method="post" action="?/sync"><button class="btn primary small">Sync {data.org} now</button></form>
		{/if}
	</div>
{:else}
	<nav class="gh-repos" aria-label="Repositories">
		{#each data.repos as r (r.full_name)}
			<a href="/github?repo={encodeURIComponent(r.full_name)}" class="gh-repo-pill" class:active={repo?.full_name === r.full_name}>
				<span>{r.name}</span>
				{#if r.language}<span class="hint">{r.language}</span>{/if}
			</a>
		{/each}
	</nav>

	{#if repo}
		<div class="gh-repo-bar">
			<div class="gh-repo-info">
				<div class="gh-repo-title-row">
					<a href={repo.html_url} target="_blank" rel="noopener noreferrer" class="gh-repo-link">{repo.full_name} ↗</a>
					<span class="gh-repo-meta-tag">{repo.default_branch}</span>
					{#if repo.head_sha}
						<code class="gh-repo-meta-tag">{repo.head_sha.slice(0, 7)}</code>
					{/if}
					{#if repo.pushed_at}
						<span class="hint">Updated {formatTimestamp(repo.pushed_at, data.zone)}</span>
					{/if}
				</div>
				{#if repo.description}<span class="hint">{repo.description}</span>{/if}
			</div>
			<nav class="seg" aria-label="Repository view">
				<a href="{baseHref}&tab=code" class:on={data.tab === 'code'}>Code ({repo.file_count ?? data.files.length})</a>
				<a href="{baseHref}&tab=commits" class:on={data.tab === 'commits'}>Commits ({repo.commit_count ?? data.commits.length})</a>
				<a href="{baseHref}&tab=prs" class:on={data.tab === 'prs'}>PRs &amp; Issues ({repo.item_count ?? data.items.length})</a>
			</nav>
		</div>

		{#if data.tab === 'code'}
			<div class="gh-code-shell">
				<aside class="card gh-tree">
					<form method="get" action="/github" class="gh-file-search">
						<input type="hidden" name="repo" value={repo.full_name} />
						<input type="hidden" name="tab" value="code" />
						<input
							type="search"
							name="q"
							bind:value={localFilter}
							placeholder="Filter files or press Enter for code…"
							aria-label="Filter files"
						/>
						{#if data.q}
							<a href="{baseHref}&tab=code" class="gh-clear-search" title="Clear search">Clear</a>
						{/if}
					</form>

					{#if isFiltering}
						<div class="gh-filter-summary">
							<span>{filteredFiles.length} {filteredFiles.length === 1 ? 'match' : 'matches'}</span>
						</div>
						<ul class="gh-tree-list">
							{#if filteredFiles.length === 0}
								<li class="gh-empty-tree">No matching files. Press Enter to search inside file contents.</li>
							{:else}
								{#each filteredFiles.slice(0, 250) as f (f.path)}
									{@const parts = splitFilePath(f.path)}
									<li class="gh-tree-item">
										<a
											href="{baseHref}&tab=code&path={encodeURIComponent(f.path)}"
											class="gh-search-result"
											class:active={data.openFile?.file.path === f.path}
											title={f.path}
										>
											<span class="gh-search-name">{parts.name}</span>
											{#if parts.dir}<span class="gh-search-dir">{parts.dir}</span>{/if}
										</a>
									</li>
								{/each}
							{/if}
						</ul>
					{:else}
						<ul class="gh-tree-list">
							<li class="gh-tree-item">
								<a href="{baseHref}&tab=code" class="gh-file-link gh-readme-link" class:active={!data.openFile} style="--depth: 0">
									<svg class="gh-ico" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
										<path d="M3 2.5h7.5A1.5 1.5 0 0 1 12 4v9.5l-4-2.25L4 13.5V4a1.5 1.5 0 0 1-1-1.5Z" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" />
									</svg>
									<span class="gh-node-name">README</span>
								</a>
							</li>
							{@render treeNodes(tree, 0)}
						</ul>
					{/if}
				</aside>

				<article class="card gh-viewer">
					{#if data.openFile}
						<header class="gh-viewer-head">
							<nav class="gh-breadcrumbs" aria-label="File path">
								<a href="{baseHref}&tab=code" class="gh-crumb">{repo.name}</a>
								{#each breadcrumbs as crumb (crumb.path)}
									<span class="gh-crumb-sep" aria-hidden="true">/</span>
									{#if crumb.isFile}
										<code class="gh-crumb-file">{crumb.name}</code>
									{:else}
										<button type="button" class="gh-crumb-btn" onclick={() => revealDir(crumb.path)}>{crumb.name}</button>
									{/if}
								{/each}
							</nav>
							<a class="link-btn small" href="{repo.html_url}/blob/{encodeURIComponent(repo.default_branch)}/{data.openFile.file.path}" target="_blank" rel="noopener noreferrer">View on GitHub ↗</a>
						</header>
						{#if data.openFile.binary}
							<p class="empty" style="margin: 0;">
								Binary or non-text file ({Math.max(1, Math.round(data.openFile.file.size / 1024))} KB).
								<a href="{repo.html_url}/blob/{encodeURIComponent(repo.default_branch)}/{data.openFile.file.path}" target="_blank" rel="noopener noreferrer">Open on GitHub ↗</a>
							</p>
						{:else if data.openFile.file.path.toLowerCase().endsWith('.md')}
							<div class="handbook" style="padding: 0; max-width: none;"><Markdown text={data.openFile.content} /></div>
						{:else}
							<pre class="gh-pre"><code>{data.openFile.content}</code></pre>
						{/if}
					{:else if repo.readme}
						<div class="handbook" style="padding: 0; max-width: none;"><Markdown text={repo.readme} /></div>
					{:else}
						<p class="empty">Select a folder or file on the left to inspect its source.</p>
					{/if}
				</article>
			</div>
		{:else if data.tab === 'commits'}
			<section class="card stack" style="max-width: 56rem;">
				{#if data.commits.length === 0}
					<p class="empty" style="margin: 0;">No commits synced yet.</p>
				{:else}
					<ul class="gh-list">
						{#each data.commits as c (c.sha)}
							<li class="gh-row-box">
								<div class="gh-row-main">
									<a href={c.html_url} target="_blank" rel="noopener noreferrer" class="gh-title">{c.message.split('\n')[0]}</a>
									<div class="gh-row-meta">
										<span>
											{#if c.member_id && c.member_name}<a href="/people/{c.member_id}">{c.member_name}</a>{:else}{c.author_name || c.author_login}{/if}
										</span>
										<span>{formatTimestamp(c.committed_at, data.zone)}</span>
									</div>
								</div>
								<a href={c.html_url} target="_blank" rel="noopener noreferrer" class="pill gh-sha"><code>{c.sha.slice(0, 7)}</code></a>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		{:else}
			<section class="card stack" style="max-width: 56rem;">
				{#if data.items.length === 0}
					<p class="empty" style="margin: 0;">No PRs or issues in this repository yet.</p>
				{:else}
					<ul class="gh-list">
						{#each data.items as g (`${g.repo}#${g.number}`)}
							<li class="gh-row-box">
								<div class="gh-row-main">
									<a href={g.html_url} target="_blank" rel="noopener noreferrer" class="gh-title">{g.title}</a>
									<div class="gh-row-meta">
										<span>#{g.number}</span>
										<span>{g.kind === 'pr' ? 'PR' : 'Issue'}</span>
										<span>
											{#if g.member_id && g.member_name}<a href="/people/{g.member_id}">{g.member_name}</a>{:else}@{g.author_login}{/if}
										</span>
										<span>{formatTimestamp(g.updated_at, data.zone)}</span>
									</div>
								</div>
								<span class="pill" class:done={g.state === 'merged'} class:overdue={g.state === 'closed'}>
									{g.draft && g.state === 'open' ? 'Draft' : g.state === 'merged' ? 'Merged' : g.state === 'open' ? 'Open' : 'Closed'}
								</span>
							</li>
						{/each}
					</ul>
				{/if}
			</section>
		{/if}
	{/if}
{/if}

<style>
	.gh-org-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; margin: -6px 0 14px; font-size: 0.84rem; color: var(--muted); }
	.gh-org-name { font-family: var(--mono); font-size: 0.82rem; color: var(--fg); font-weight: 500; }
	.gh-sync-banner { margin-bottom: 14px; padding: 9px 13px; border-radius: 10px; font-size: 0.86rem; border: 1px solid color-mix(in srgb, var(--ok, #22c55e) 40%, var(--line)); background: color-mix(in srgb, var(--ok, #22c55e) 10%, var(--surface)); color: var(--fg); }
	.gh-sync-banner.is-warn { border-color: color-mix(in srgb, #f59e0b 45%, var(--line)); background: color-mix(in srgb, #f59e0b 10%, var(--surface)); }
	.gh-sync-banner.is-err { border-color: color-mix(in srgb, var(--accent) 55%, var(--line)); background: color-mix(in srgb, var(--accent) 12%, var(--surface)); }

	.gh-repos { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
	.gh-repo-pill { display: inline-flex; align-items: baseline; gap: 8px; padding: 6px 12px; border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--fg); text-decoration: none; font-size: 0.88rem; font-weight: 500; cursor: pointer; }
	.gh-repo-pill:hover { border-color: var(--line-strong); background: var(--raised); }
	.gh-repo-pill.active { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, var(--surface)); font-weight: 600; }

	.gh-repo-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
	.gh-repo-info { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
	.gh-repo-title-row { display: flex; flex-wrap: wrap; align-items: baseline; gap: 12px; }
	.gh-repo-link { font-weight: 600; color: var(--fg); text-decoration: none; }
	.gh-repo-link:hover { text-decoration: underline; }
	.gh-repo-meta-tag { font-family: var(--mono); font-size: 0.78rem; color: var(--muted); }
	.gh-repo-bar .seg { display: inline-flex; padding: 2px; gap: 2px; }
	.gh-repo-bar .seg a { padding: 5px 11px; border-radius: 7px; text-decoration: none; color: var(--muted); font-size: 0.84rem; font-weight: 600; cursor: pointer; }
	.gh-repo-bar .seg a.on { background: var(--raised); color: var(--fg); }

	.gh-code-shell { display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: 16px; align-items: start; }
	.gh-tree { padding: 10px; display: grid; gap: 8px; max-height: calc(100dvh - 180px); overflow-y: auto; position: sticky; top: 18px; }
	.gh-file-search { display: flex; align-items: center; gap: 6px; }
	.gh-file-search input { flex: 1; min-width: 0; min-height: 34px; padding: 5px 10px; font-size: 0.84rem; }
	.gh-clear-search { font-size: 0.78rem; color: var(--muted); text-decoration: none; padding: 4px 6px; border-radius: 6px; flex: none; cursor: pointer; }
	.gh-clear-search:hover { background: var(--surface-2); color: var(--fg); }
	.gh-filter-summary { font-size: 0.76rem; color: var(--muted); padding: 0 6px; }

	.gh-tree-list { list-style: none; padding: 0; margin: 0; display: grid; gap: 1px; }
	.gh-tree-item { min-width: 0; }
	.gh-dir-btn,
	.gh-file-link {
		width: 100%;
		display: flex;
		align-items: center;
		gap: 7px;
		padding: 5px 8px 5px calc(8px + var(--depth, 0) * 14px);
		border-radius: 7px;
		border: 0;
		background: transparent;
		text-decoration: none;
		text-align: left;
		color: var(--muted);
		font: 500 0.82rem/1.35 var(--mono);
		cursor: pointer;
	}
	.gh-dir-btn { color: var(--fg); }
	.gh-dir-btn:hover,
	.gh-file-link:hover { background: var(--surface-2); color: var(--fg); }
	.gh-file-link.active { background: var(--raised); color: var(--fg); font-weight: 600; }
	.gh-readme-link { font-family: var(--sans); font-weight: 600; margin-bottom: 2px; }
	.gh-chev { flex: none; color: var(--muted); transition: transform 0.14s ease; }
	.gh-dir-btn.open .gh-chev { transform: rotate(90deg); }
	.gh-ico { flex: none; color: var(--muted); }
	.gh-ico-folder { color: color-mix(in srgb, var(--fg) 70%, var(--muted)); }
	.gh-node-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
	.gh-node-count { flex: none; font-size: 0.72rem; color: var(--muted); opacity: 0.75; }

	.gh-search-result { display: grid; gap: 1px; padding: 6px 8px; border-radius: 7px; text-decoration: none; cursor: pointer; }
	.gh-search-result:hover { background: var(--surface-2); }
	.gh-search-result.active { background: var(--raised); }
	.gh-search-name { font: 600 0.82rem/1.3 var(--mono); color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.gh-search-dir { font: 400 0.73rem/1.3 var(--mono); color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.gh-empty-tree { padding: 10px 8px; font-size: 0.82rem; color: var(--muted); }

	.gh-viewer { min-width: 0; overflow-x: auto; }
	.gh-viewer-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding-bottom: 10px; margin-bottom: 12px; border-bottom: 1px solid var(--line); }
	.gh-breadcrumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 0.84rem; min-width: 0; }
	.gh-crumb,
	.gh-crumb-btn { background: transparent; border: 0; padding: 2px 5px; border-radius: 5px; color: var(--muted); font: 500 0.84rem/1.2 var(--mono); text-decoration: none; cursor: pointer; }
	.gh-crumb:hover,
	.gh-crumb-btn:hover { background: var(--surface-2); color: var(--fg); }
	.gh-crumb-sep { color: var(--muted); opacity: 0.6; font-family: var(--mono); }
	.gh-crumb-file { font-size: 0.84rem; font-weight: 600; color: var(--fg); padding: 2px 4px; overflow-wrap: anywhere; }

	.gh-pre { margin: 0; padding: 12px; border-radius: 10px; background: var(--bg); border: 1px solid var(--line); overflow-x: auto; font: 400 0.82rem/1.55 var(--mono); color: var(--fg); }
	.gh-list { list-style: none; padding: 0; margin: 0; display: grid; }
	.gh-row-box { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 11px 6px; border-bottom: 1px solid var(--line); }
	.gh-row-box:first-child { padding-top: 2px; }
	.gh-row-box:last-child { border-bottom: 0; padding-bottom: 2px; }
	.gh-row-main { display: grid; gap: 4px; min-width: 0; }
	.gh-row-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 0.8rem; color: var(--muted); }
	.gh-row-meta a { color: var(--fg); text-decoration: none; }
	.gh-row-meta a:hover { text-decoration: underline; }
	.gh-title { font-weight: 500; font-size: 0.92rem; color: var(--fg); text-decoration: none; overflow-wrap: anywhere; }
	.gh-title:hover { text-decoration: underline; }
	.gh-sha { text-decoration: none; flex: none; cursor: pointer; }

	@media (max-width: 820px) {
		.gh-code-shell { grid-template-columns: minmax(0, 1fr); }
		.gh-tree { position: static; max-height: 320px; padding-bottom: 14px; }
	}
</style>
