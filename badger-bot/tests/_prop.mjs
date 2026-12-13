export function createRng(seed) {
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

export async function forall(label, opts, gen, prop) {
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
