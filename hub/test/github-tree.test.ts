import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ancestorDirs, buildGithubTree, splitFilePath } from '../src/lib/github-tree.ts';

test('buildGithubTree groups nested files under top-level folders with dirs sorted before root files', () => {
	const tree = buildGithubTree([
		{ path: 'README.md', size: 1200 },
		{ path: '.github/workflows/check.yml', size: 500 },
		{ path: '.github/CODEOWNERS', size: 80 },
		{ path: 'hub/src/lib/server/pdf.ts', size: 9000 },
		{ path: 'hub/package.json', size: 800 },
		{ path: 'AGENTS.md', size: 400 }
	]);

	// Layer 1 has ONLY 2 top-level directories (.github, hub) followed by 2 root files (AGENTS.md, README.md)
	assert.deepEqual(
		tree.map((n) => `${n.kind}:${n.name}`),
		['dir:.github', 'dir:hub', 'file:AGENTS.md', 'file:README.md']
	);

	const ghDir = tree[0];
	assert.equal(ghDir.kind, 'dir');
	assert.equal(ghDir.fileCount, 2);
	assert.deepEqual(
		ghDir.children.map((n) => `${n.kind}:${n.name}`),
		['dir:workflows', 'file:CODEOWNERS']
	);

	const hubDir = tree[1];
	assert.equal(hubDir.kind, 'dir');
	assert.equal(hubDir.fileCount, 2);
	assert.deepEqual(
		hubDir.children.map((n) => `${n.kind}:${n.name}`),
		['dir:src', 'file:package.json']
	);
});

test('ancestorDirs and splitFilePath handle root and nested paths', () => {
	assert.deepEqual(ancestorDirs('README.md'), []);
	assert.deepEqual(ancestorDirs('hub/src/lib/server/pdf.ts'), [
		'hub',
		'hub/src',
		'hub/src/lib',
		'hub/src/lib/server'
	]);
	assert.deepEqual(splitFilePath('README.md'), { dir: '', name: 'README.md' });
	assert.deepEqual(splitFilePath('hub/src/app.css'), { dir: 'hub/src', name: 'app.css' });
});
