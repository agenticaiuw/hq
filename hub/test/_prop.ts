import { DatabaseSync } from 'node:sqlite';

export type Rng = {
	next(): number;
	int(min: number, max: number): number;
	bool(p?: number): boolean;
	pick<T>(items: readonly T[]): T;
	subset<T>(items: readonly T[], p?: number): T[];
	str(alphabet: string, min: number, max: number): string;
};

export function createRng(seed: number): Rng {
	let s = seed >>> 0;
	const next = () => {
		s = (s + 0x6d2b79f5) >>> 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	return {
		next,
		int(min, max) {
			return min + Math.floor(next() * (max - min + 1));
		},
		bool(p = 0.5) {
			return next() < p;
		},
		pick(items) {
			return items[Math.floor(next() * items.length)];
		},
		subset(items, p = 0.5) {
			return items.filter(() => next() < p);
		},
		str(alphabet, min, max) {
			const len = min + Math.floor(next() * (max - min + 1));
			let out = '';
			for (let i = 0; i < len; i++) out += alphabet[Math.floor(next() * alphabet.length)];
			return out;
		}
	};
}

export async function forall<T>(
	label: string,
	opts: { runs?: number; seed?: number },
	gen: (rng: Rng) => T,
	prop: (value: T, rng: Rng) => void | Promise<void>
): Promise<void> {
	const runs = opts.runs ?? 200;
	const baseSeed = Number(process.env.PROP_SEED ?? opts.seed ?? 0x5eed1234) >>> 0;
	for (let i = 0; i < runs; i++) {
		const rng = createRng((baseSeed + Math.imul(i + 1, 0x9e3779b1)) >>> 0);
		const value = gen(rng);
		try {
			await prop(value, rng);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new Error(`[prop:${label}] failed on run ${i} (seed=${baseSeed}): ${msg}\n  input=${JSON.stringify(value)?.slice(0, 600)}`);
		}
	}
}

export const XSS_FRAGMENTS = [
	'<script>alert(1)</script>',
	'<scr<script></script>ipt>alert(1)</scr<script></script>ipt>',
	'<script src=//evil.example/x.js>',
	'<SCRIPT>alert(1)</script >',
	'<img src=x onerror=alert(1)>',
	'<img src=x data-x=a"b onerror=alert(1)>',
	'<img src=x data-x=a\'b onload=alert(1)>',
	'<img src="https://ok.example/a.png" alt="a &quot;quote&quot; &amp; <b>tag</b>">',
	'<a href="javascript:alert(1)">click</a>',
	'<a href="JaVaScRiPt:alert(1)">click</a>',
	'<a href="&#106;avascript:alert(1)">click</a>',
	'<a href="vbscript:alert(1)">click</a>',
	'<a href="data:text/html,<script>alert(1)</script>">x</a>',
	'<a title=">" onclick="alert(1)" href="https://ok.example">ok</a>',
	'<svg onload=alert(1)><script>1</script></svg>',
	'<math><mtext><script>alert(1)</script></mtext></math>',
	'<iframe src="https://evil.example"></iframe>',
	'<style>body{background:url(javascript:alert(1))}</style>',
	'<p>Safe <strong>bold</strong> &amp; <em>italic</em></p>',
	'<div data-hub-block="ask" data-id="7" contenteditable="false"></div>',
	'<div data-hub-block="evil" data-id="0" onclick="alert(1)">x</div>'
] as const;

export function genXssHtml(rng: Rng): string {
	const count = rng.int(1, 5);
	const parts: string[] = [];
	for (let i = 0; i < count; i++) parts.push(rng.pick(XSS_FRAGMENTS));
	return parts.join(rng.pick(['', '\n', ' ']));
}

export function makeSqliteD1(schemaSql?: string): { sql: DatabaseSync; db: D1Database } {
	const sql = new DatabaseSync(':memory:');
	if (schemaSql) sql.exec(schemaSql);
	const makeStmt = (q: string, bound: unknown[] = []) => ({
		_q: q,
		_bound: bound,
		bind: (...params: unknown[]) => makeStmt(q, params),
		first: async <T = Record<string, unknown>>() => (sql.prepare(q).get(...(bound as never[])) as T | undefined) ?? null,
		all: async <T = Record<string, unknown>>() => ({ results: sql.prepare(q).all(...(bound as never[])) as T[] }),
		run: async () => {
			const res = sql.prepare(q).run(...(bound as never[]));
			return { results: [], meta: { last_row_id: Number(res.lastInsertRowid), changes: Number(res.changes) } };
		}
	});
	const db = {
		prepare: (q: string) => makeStmt(q),
		batch: async (stmts: Array<{ _q: string; all: () => Promise<unknown>; run: () => Promise<unknown> }>) => {
			const out = [];
			for (const s of stmts) out.push(/^\s*(?:SELECT|WITH|PRAGMA)\b/i.test(s._q) ? await s.all() : await s.run());
			return out;
		}
	} as unknown as D1Database;
	return { sql, db };
}
