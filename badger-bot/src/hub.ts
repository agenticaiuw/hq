// The club's meetings and events, read live from the hub, the one place they're
// kept. The hub decides what the asker sees: it matches their Discord names to
// the roster and shows the meetings they'd see there.
import type { DiscordMessage } from "./discord.ts";
import type { FunctionTool } from "./openai.ts";

const HUB = "https://hub.agenticaiuw.com";
const TIMEOUT_MS = 8_000;
const MCP_TIMEOUT_MS = 15_000;

export async function hubMeetings(env: Env, message: DiscordMessage, exec: boolean, from?: unknown, to?: unknown): Promise<string> {
	// Only send immutable Discord ID and account username — never mutable display names or server nicknames.
	const query = new URLSearchParams({
		discord_id: message.author.id,
		discord: message.author.username.replace(/,/g, " "),
		exec: exec ? "1" : "0",
	});
	if (typeof from === "string" && from) query.set("from", from);
	if (typeof to === "string" && to) query.set("to", to);
	try {
		const res = await fetch(`${HUB}/api/bot/meetings?${query}`, {
			headers: { Authorization: `Bearer ${env.HUB_TOKEN}` },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const text = await res.text();
		if (res.status === 400) return text;
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return text;
	} catch (error) {
		console.error("hub meetings unreachable", String(error));
		return `The hub's meetings couldn't be loaded just now. Say you couldn't check, and point people to ${HUB}/meetings.`;
	}
}

/**
 * The club's Handbook, read live from the hub: how the club works, its teams, meetings, money and
 * decisions, each written once and kept current there. Execs also get the exec-only pages.
 */
export async function hubHandbook(env: Env, exec: boolean): Promise<string> {
	try {
		const res = await fetch(`${HUB}/api/bot/knowledge?exec=${exec ? "1" : "0"}`, {
			headers: { Authorization: `Bearer ${env.HUB_TOKEN}` },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return await res.text();
	} catch (error) {
		console.error("hub handbook unreachable", String(error));
		return `The hub's Handbook couldn't be loaded just now. Say you couldn't check, and point people to ${HUB}/handbook.`;
	}
}

async function callHubMcp(
	env: Env,
	message: DiscordMessage,
	method: string,
	params?: Record<string, unknown>,
): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
	if (!env.HUB_TOKEN) return { ok: false, error: "HUB_TOKEN is not configured on Badger." };
	try {
		const res = await fetch(`${HUB}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${env.HUB_TOKEN}`,
				"Content-Type": "application/json",
				Accept: "application/json",
				"X-Badger-Discord-Id": message.author.id,
				"X-Badger-Discord-Username": message.author.username,
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
			signal: AbortSignal.timeout(MCP_TIMEOUT_MS),
		});
		const data = (await res.json().catch(() => null)) as { result?: unknown; error?: { message?: string } } | null;
		if (!res.ok || data?.error) {
			return { ok: false, error: data?.error?.message || `Hub MCP error (HTTP ${res.status})` };
		}
		return { ok: true, result: data?.result };
	} catch (error) {
		console.error("hub mcp unreachable", String(error));
		return { ok: false, error: "Could not reach the Hub MCP endpoint right now." };
	}
}

/**
 * Hub MCP tools scoped to the Discord sender's linked Hub account.
 * The Hub verifies Badger's shared token and resolves the member strictly from
 * Discord's authenticated user ID / username, enforcing their exact Hub permissions.
 */
export function hubMcpTools(env: Env, message: DiscordMessage): FunctionTool[] {
	const listTools: FunctionTool = {
		name: "hub_list_tools",
		description:
			"List the Agentic AI UW Hub MCP tools available to the person asking (tasks, board tasks, meetings, teams, people, knowledge base, outreach, email, etc.). Call this first when they ask to view or change something in the Hub so you know the exact tool names and parameters allowed for their Hub account.",
		parameters: {
			type: "object",
			properties: {
				filter: { type: "string", description: "Optional keyword to filter tool names/descriptions (e.g. 'task', 'meeting', 'team')." },
			},
		},
		async run(args) {
			const res = await callHubMcp(env, message, "tools/list");
			if (!res.ok) return res.error;
			const tools = ((res.result as { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> })?.tools ?? []);
			const q = typeof args.filter === "string" ? args.filter.trim().toLowerCase() : "";
			const filtered = q
				? tools.filter((t) => t.name.toLowerCase().includes(q) || (t.description ?? "").toLowerCase().includes(q))
				: tools;
			if (!filtered.length) return q ? `No Hub MCP tools matched "${q}".` : "No Hub MCP tools available.";
			return filtered
				.map((t) => `- ${t.name}: ${t.description ?? ""}\n  schema: ${JSON.stringify(t.inputSchema ?? {})}`)
				.join("\n");
		},
	};

	const callTool: FunctionTool = {
		name: "hub_call_tool",
		description:
			"Run a Hub MCP tool on behalf of the person asking, using their linked Hub account and permissions. Always check hub_list_tools first if you aren't sure of the exact tool name or arguments.",
		parameters: {
			type: "object",
			properties: {
				name: { type: "string", description: "Exact Hub MCP tool name (from hub_list_tools)." },
				arguments: { type: "object", description: "Arguments object for the tool." },
			},
			required: ["name"],
		},
		async run(args) {
			const name = typeof args.name === "string" ? args.name.trim() : "";
			if (!name) return "Tool name is required.";
			const toolArgs = args.arguments && typeof args.arguments === "object" ? (args.arguments as Record<string, unknown>) : {};
			const res = await callHubMcp(env, message, "tools/call", { name, arguments: toolArgs });
			if (!res.ok) return res.error;
			const content = (res.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean })?.content;
			if (Array.isArray(content)) {
				const text = content.map((c) => c.text ?? "").filter(Boolean).join("\n");
				if (text) return text;
			}
			return JSON.stringify(res.result ?? { ok: true });
		},
	};

	return [listTools, callTool];
}

export interface HubDiscordChannelPayload {
	id: string;
	name: string;
	type: number;
	parent_id?: string;
	category_name?: string;
	topic?: string;
	position?: number;
	is_private: boolean;
}

export interface HubDiscordMessagePayload {
	id: string;
	channel_id: string;
	author_id: string;
	author_name: string;
	author_username: string;
	author_bot: boolean;
	content: string;
	attachments: Array<{ filename: string; url: string; content_type?: string; size?: number }>;
	embeds: Array<{ title?: string; description?: string; url?: string }>;
	reply_to_id: string;
	created_at: string;
	edited_at: string;
}

export function serializeDiscordMessage(m: DiscordMessage): HubDiscordMessagePayload {
	const snapText = (m.message_snapshots ?? [])
		.map((s) => s.message?.content ?? "")
		.filter(Boolean)
		.join("\n");
	const content = [m.content ?? "", snapText].filter(Boolean).join("\n").slice(0, 8000);
	const attachments = [
		...(m.attachments ?? []),
		...(m.message_snapshots ?? []).flatMap((s) => s.message?.attachments ?? []),
	]
		.slice(0, 10)
		.map((a) => ({
			filename: a.filename,
			url: a.url,
			...(a.content_type ? { content_type: a.content_type } : {}),
			...(typeof a.size === "number" ? { size: a.size } : {}),
		}));
	const embeds = [
		...(m.embeds ?? []),
		...(m.message_snapshots ?? []).flatMap((s) => s.message?.embeds ?? []),
	]
		.slice(0, 6)
		.map((e) => ({
			...(e.title ? { title: e.title.slice(0, 300) } : {}),
			...(e.description ? { description: e.description.slice(0, 800) } : {}),
			...(e.url ? { url: e.url.slice(0, 500) } : {}),
		}))
		.filter((e) => e.title || e.description || e.url);
	const authorName = m.member?.nick || m.author?.global_name || m.author?.username || "Unknown";
	const snowflakeMs = /^\d{17,20}$/.test(m.id) ? Number((BigInt(m.id) >> 22n) + 1420070400000n) : Date.now();
	return {
		id: m.id,
		channel_id: m.channel_id,
		author_id: m.author?.id ?? "",
		author_name: authorName.slice(0, 120),
		author_username: (m.author?.username ?? "").slice(0, 100),
		author_bot: Boolean(m.author?.bot),
		content,
		attachments,
		embeds,
		reply_to_id: m.message_reference?.message_id ?? "",
		created_at: m.timestamp || new Date(snowflakeMs).toISOString(),
		edited_at: m.edited_timestamp || "",
	};
}

export async function pushDiscordSyncToHub(
	env: Env,
	payload: {
		channels?: HubDiscordChannelPayload[];
		messages?: HubDiscordMessagePayload[];
		deletes?: string[];
		archiveStatus?: string;
	},
): Promise<{ ok: boolean; error?: string }> {
	if (!env.HUB_TOKEN) return { ok: false, error: "HUB_TOKEN not configured" };
	try {
		const res = await fetch(`${HUB}/api/bot/discord-sync`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${env.HUB_TOKEN}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(15_000),
		});
		if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
