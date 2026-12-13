import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { forall } from './_prop.mjs';

registerHooks({
	resolve(specifier, context, next) {
		if (specifier === 'cloudflare:workers') {
			return {
				shortCircuit: true,
				url: 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')
			};
		}
		return next(specifier, context);
	}
});

const discord = await import('../src/discord.ts');
const { mentionBits } = await import('../src/mention-permissions.ts');
const { syncRolesFromHub } = await import('../src/roles.ts');
const { addressesBadgerByName, decideReadMode } = await import('../src/listening.ts');
const { gatewayHealth } = await import('../src/gateway.ts');

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('P7.1 postingChannelOf & R95 read-only channel posting invariants', async () => {
	const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
	const channelTypes = [0, 1, 2, 3, 4, 5, 10, 11, 12];
	const names = ['ask-badger', 'ask-badge', 'general', 'exec-board', 'announcements', 'ask-badger-2', 'ASK-BADGER'];
	await forall(
		'posting-channel-guard',
		{ runs: 300 },
		(rng) => ({
			method: rng.pick(methods),
			chId: String(rng.int(100000, 9999999)),
			kind: rng.pick(['messages', 'typing', 'reactions', 'threads', 'channels', 'roles', 'members']),
			type: rng.pick(channelTypes),
			name: rng.pick(names)
		}),
		({ method, chId, kind, type, name }) => {
			const path =
				kind === 'messages' ? `/channels/${chId}/messages` :
				kind === 'typing' ? `/channels/${chId}/typing` :
				kind === 'reactions' ? `/channels/${chId}/messages/99/reactions/%F0%9F%91%8D/@me` :
				kind === 'threads' ? `/channels/${chId}/threads` :
				kind === 'channels' ? `/channels/${chId}` :
				kind === 'roles' ? `/guilds/1/members/2/roles/${chId}` :
				`/guilds/1/members/${chId}`;
			const target = discord.postingChannelOf(method, path);
			if (method === 'GET' || method === 'DELETE' || kind === 'channels' || kind === 'roles' || kind === 'members') {
				assert.equal(target, null);
			} else if (kind === 'messages' && method === 'POST') {
				assert.equal(target, chId);
			}
			const allowed = discord.isPostingChannel({ id: chId, type, name });
			const expectedName = name.toLowerCase() === 'ask-badger' || name.toLowerCase() === 'ask-badge';
			const expectedType = type === 0 || type === 5;
			assert.equal(allowed, expectedName && expectedType);
		}
	);
});

test('P7.1b normalizeDiscordPath & postingChannelOf defeat query/slash/traversal bypasses', async () => {
	const suffixes = ['', '/', '//', '?wait=true', '?foo=bar#baz', '/./', '/../messages'];
	const methods = ['POST', 'PUT', 'PATCH'];
	await forall(
		'posting-path-normalization',
		{ runs: 250 },
		(rng) => ({
			method: rng.pick(methods),
			chId: String(rng.int(100000, 9999999)),
			suffix: rng.pick(suffixes),
			bad: rng.pick(['//evil.com/channels/1/messages', '/\\evil.com', 'channels/1/messages', '/channels/1\n/messages'])
		}),
		({ method, chId, suffix, bad }) => {
			assert.throws(() => discord.normalizeDiscordPath(bad));
			const p = `/channels/${chId}/messages${suffix}`;
			assert.equal(discord.postingChannelOf(method, p), chId);
			const dotBypass = `/channels/999/../${chId}/typing?x=1`;
			assert.equal(discord.postingChannelOf(method, dotBypass), chId);
		}
	);
});

test('P7.2 mentionBits preserves all 60 unrelated permission bits and never sets both allow & deny', async () => {
	const P = discord.PERMISSIONS;
	const states = ['allow', 'deny', 'inherit'];
	await forall(
		'mention-bits-preservation',
		{ runs: 500 },
		(rng) => {
			const randMask = () => (BigInt(rng.int(0, 0x3fffffff)) << 30n) | BigInt(rng.int(0, 0x3fffffff));
			return { allow: randMask(), deny: randMask(), state: rng.pick(states) };
		},
		({ allow, deny, state }) => {
			const out = mentionBits(allow, deny, state);
			const outAllow = BigInt(out.allow);
			const outDeny = BigInt(out.deny);
			const unrelated = ~P.MENTION_EVERYONE;
			assert.equal(outAllow & unrelated, allow & unrelated);
			assert.equal(outDeny & unrelated, deny & unrelated);
			assert.equal(outAllow & outDeny & P.MENTION_EVERYONE, 0n);
			if (state === 'allow') assert.equal((outAllow & P.MENTION_EVERYONE) !== 0n, true);
			if (state === 'deny') assert.equal((outDeny & P.MENTION_EVERYONE) !== 0n, true);
			if (state === 'inherit') {
				assert.equal(outAllow & P.MENTION_EVERYONE, 0n);
				assert.equal(outDeny & P.MENTION_EVERYONE, 0n);
			}
			// Idempotence
			const out2 = mentionBits(outAllow, outDeny, state);
			assert.deepEqual(out2, out);
		}
	);
});

test('P7.3 syncRolesFromHub never touches unmanaged/@everyone/bot roles, never posts messages, and is idempotent', async () => {
	const GUILD = '1496046349894811758';
	const ENV = { DISCORD_BOT_TOKEN: 'test-token', CLUB_GUILD_ID: GUILD };
	await forall(
		'role-sync-safety-idempotence',
		{ runs: 80 },
		(rng) => {
			const managedNames = ['Exec', 'Lead', 'Hardware', 'Cloud'];
			const unmanagedNames = ['Nitro Booster', 'Alumni', 'BotManaged'];
			const guildRoles = [
				{ id: GUILD, name: '@everyone', position: 0, managed: false },
				{ id: '10', name: 'Exec', position: 5, managed: false },
				{ id: '11', name: 'Lead', position: 4, managed: false },
				{ id: '12', name: 'Hardware', position: 3, managed: false },
				{ id: '13', name: 'Cloud', position: 2, managed: false },
				{ id: '20', name: 'Nitro Booster', position: 6, managed: false },
				{ id: '21', name: 'Alumni', position: 1, managed: false },
				{ id: '22', name: 'BotManaged', position: 7, managed: true }
			];
			const members = Array.from({ length: rng.int(1, 5) }, (_, idx) => {
				const uid = String(1000 + idx);
				const initialRoles = rng.subset(['10', '11', '12', '13', '20', '21', '22'], 0.45);
				const desiredNames = rng.subset(managedNames, 0.45);
				return { uid, username: `user${idx}`, initialRoles, desiredNames, unmanagedNames };
			});
			return { managedNames, guildRoles, members, dryRun: rng.bool(0.35) };
		},
		async ({ managedNames, guildRoles, members, dryRun }) => {
			const memberRoles = new Map(members.map((m) => [m.uid, new Set(m.initialRoles)]));
			const writes = [];
			globalThis.fetch = async (url, init = {}) => {
				const method = (init.method || 'GET').toUpperCase();
				const path = new URL(String(url)).pathname;
				assert.ok(!path.includes('/messages'), `Forbidden message write: ${method} ${path}`);
				if (path === `/api/v10/guilds/${GUILD}/roles` && method === 'GET') {
					return Response.json(guildRoles);
				}
				if (path === `/api/v10/guilds/${GUILD}/members` && method === 'GET') {
					return Response.json(
						members.map((m) => ({
							user: { id: m.uid, username: m.username },
							roles: [...memberRoles.get(m.uid)]
						}))
					);
				}
				const roleMatch = path.match(/^\/api\/v10\/guilds\/\d+\/members\/(\d+)\/roles\/(\d+)$/);
				if (roleMatch && (method === 'PUT' || method === 'DELETE')) {
					const [, uid, rid] = roleMatch;
					assert.ok(['10', '11', '12', '13'].includes(rid), `Touched non-managed role ${rid}`);
					assert.equal(dryRun, false, 'Write occurred during dryRun');
					writes.push({ method, uid, rid });
					if (method === 'PUT') memberRoles.get(uid)?.add(rid);
					else memberRoles.get(uid)?.delete(rid);
					return new Response(null, { status: 204 });
				}
				throw new Error(`Unexpected Discord call: ${method} ${path}`);
			};

			const plan = {
				managedRoles: managedNames,
				members: members.map((m) => ({ discord: m.username, roles: m.desiredNames }))
			};
			await syncRolesFromHub(ENV, plan, { dryRun });

			// Unmanaged roles must be completely untouched for every member
			for (const m of members) {
				const beforeUnmanaged = m.initialRoles.filter((r) => ['20', '21', '22'].includes(r)).sort();
				const afterUnmanaged = [...memberRoles.get(m.uid)].filter((r) => ['20', '21', '22'].includes(r)).sort();
				assert.deepEqual(afterUnmanaged, beforeUnmanaged);
			}

			// If not dryRun, a second run must produce ZERO writes (idempotence)
			if (!dryRun) {
				const beforeCount = writes.length;
				const second = await syncRolesFromHub(ENV, plan, { dryRun: false });
				assert.equal(writes.length, beforeCount);
				assert.equal(second.added, 0);
				assert.equal(second.removed, 0);
			}
		}
	);
});

test('P7.4 decideReadMode & addressesBadgerByName invariants', async () => {
	await forall(
		'listening-mode',
		{ runs: 300 },
		(rng) => ({
			listening: rng.bool(),
			direct: rng.bool(),
			hasContent: rng.bool(0.9),
			namedAddress: rng.bool(),
			addressedElsewhere: rng.bool(),
			coolingDown: rng.bool(),
			recently: rng.bool(),
			quoteText: rng.pick(['> Badger help', '`Badger help`', '```Badger help```'])
		}),
		async ({ listening, direct, hasContent, namedAddress, addressedElsewhere, coolingDown, recently, quoteText }) => {
			assert.equal(addressesBadgerByName(quoteText), false);
			const mode = await decideReadMode({
				listening,
				direct,
				hasContent,
				namedAddress,
				addressedElsewhere,
				coolingDown,
				recentlyTalking: async () => recently
			});
			if (!listening && !direct) {
				if (coolingDown || addressedElsewhere || !hasContent) assert.equal(mode, null);
			}
			if (listening && hasContent) {
				assert.ok(mode === 'direct' || mode === 'follow-up' || mode === 'listening');
				if (direct || namedAddress) assert.equal(mode, 'direct');
			}
		}
	);
});

test('P7.6 gatewayHealth invariants across arbitrary socket/heartbeat states', async () => {
	await forall(
		'gateway-health',
		{ runs: 300 },
		(rng) => {
			const now = 10_000_000;
			return {
				readyState: rng.pick([null, 0, 1, 2, 3]),
				heartbeatIntervalMs: rng.bool(0.25) ? null : rng.int(10000, 60000),
				ackAge: rng.int(0, 200000),
				connAge: rng.int(0, 200000),
				now
			};
		},
		({ readyState, heartbeatIntervalMs, ackAge, connAge, now }) => {
			const state = {
				wsUrl: 'wss://gateway.example',
				sessionId: 's',
				heartbeatIntervalMs,
				lastHeartbeatAck: now - ackAge,
				connectedAt: new Date(now - connAge).toISOString(),
				reconnectDisabled: false
			};
			const h = gatewayHealth(state, readyState, now);
			if (readyState !== 1) assert.equal(h.healthy, false);
			assert.equal(h.healthy && h.stale, false);
		}
	);
});
