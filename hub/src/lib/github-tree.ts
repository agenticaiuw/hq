export type GithubTreeFile = {
	kind: 'file';
	name: string;
	path: string;
	size: number;
};

export type GithubTreeDir = {
	kind: 'dir';
	name: string;
	path: string;
	fileCount: number;
	children: GithubTreeNode[];
};

export type GithubTreeNode = GithubTreeDir | GithubTreeFile;

type MutableDir = {
	kind: 'dir';
	name: string;
	path: string;
	fileCount: number;
	dirs: Map<string, MutableDir>;
	files: GithubTreeFile[];
};

function makeDir(name: string, path: string): MutableDir {
	return { kind: 'dir', name, path, fileCount: 0, dirs: new Map(), files: [] };
}

function finalizeDir(dir: MutableDir): GithubTreeNode[] {
	const sortedDirs = [...dir.dirs.values()]
		.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
		.map<GithubTreeDir>((d) => ({
			kind: 'dir',
			name: d.name,
			path: d.path,
			fileCount: d.fileCount,
			children: finalizeDir(d)
		}));
	const sortedFiles = [...dir.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
	return [...sortedDirs, ...sortedFiles];
}

/**
 * Group flat repository file paths into a nested folder tree with directories
 * sorted before files at every level so only top-level entries appear on layer 1.
 */
export function buildGithubTree(files: ReadonlyArray<{ path: string; size?: number }>): GithubTreeNode[] {
	const root = makeDir('', '');
	for (const f of files) {
		const raw = (f.path ?? '').replace(/^\/+|\/+$/g, '');
		if (!raw) continue;
		const parts = raw.split('/').filter(Boolean);
		if (!parts.length) continue;

		let cur = root;
		for (let i = 0; i < parts.length - 1; i++) {
			const seg = parts[i];
			const dirPath = cur.path ? `${cur.path}/${seg}` : seg;
			let next = cur.dirs.get(seg);
			if (!next) {
				next = makeDir(seg, dirPath);
				cur.dirs.set(seg, next);
			}
			next.fileCount++;
			cur = next;
		}
		cur.files.push({
			kind: 'file',
			name: parts[parts.length - 1],
			path: raw,
			size: Number(f.size ?? 0)
		});
	}
	return finalizeDir(root);
}

/** Return ancestor directory paths (outermost to innermost) for a given file path. */
export function ancestorDirs(filePath: string): string[] {
	const parts = (filePath ?? '').replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);
	const out: string[] = [];
	for (let i = 0; i < parts.length - 1; i++) {
		out.push(parts.slice(0, i + 1).join('/'));
	}
	return out;
}

/** Split a file path into parent directory label and filename for search results. */
export function splitFilePath(filePath: string): { dir: string; name: string } {
	const clean = (filePath ?? '').replace(/^\/+|\/+$/g, '');
	const idx = clean.lastIndexOf('/');
	if (idx === -1) return { dir: '', name: clean };
	return { dir: clean.slice(0, idx), name: clean.slice(idx + 1) };
}
