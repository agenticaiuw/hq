import { error } from '@sveltejs/kit';
import { isExec } from '$lib/perm';
import { all } from '$lib/server/db';
import { availableTools, createMcpDispatch, handleMcpMessage } from '$lib/server/mcp';
import type { RequestHandler } from './$types';

const MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const CORE_TOOLS = new Set(
	'list_teams get_team create_subteam add_team_member update_team_member remove_team_member list_people list_tasks create_task edit_task update_task_status create_board_task edit_board_task list_meetings get_meeting create_meeting add_meeting_agenda list_knowledge get_knowledge create_knowledge_page save_knowledge_page list_contacts create_contact update_contact'.split(' ')
);

type AiCall = { id?: string; name?: string; arguments?: Record<string, unknown> | string; function?: { name: string; arguments: Record<string, unknown> | string } };
type AiRes = { response?: string; tool_calls?: AiCall[]; choices?: { message?: { content?: string; tool_calls?: AiCall[] } }[] };

function coerceArgs(args: Record<string, unknown>, schema?: Record<string, unknown>) {
	const props = (schema?.properties ?? {}) as Record<string, { type?: string }>;
	const out: Record<string, unknown> = { ...args };
	for (const [k, v] of Object.entries(out)) {
		if ((props[k]?.type === 'integer' || props[k]?.type === 'number') && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v.trim())) out[k] = Number(v.trim());
	}
	return out;
}

export const POST: RequestHandler = async (event) => {
	const { env, viewer } = event.locals;
	if (!env.AI) error(503, 'Workers AI is not configured.');
	const body = (await event.request.json().catch(() => null)) as { prompt?: string; context?: string } | null;
	if (!body) error(400, 'Invalid JSON body.');
	const prompt = String(body.prompt ?? '').trim().slice(0, 1000);
	const context = String(body.context ?? '').trim().slice(0, 1800);
	if (!prompt) return new Response(JSON.stringify({ type: 'error', message: 'Enter an instruction.' }) + '\n', { status: 400, headers: { 'content-type': 'application/x-ndjson' } });

	const dispatch = createMcpDispatch(event);

	const enc = new TextEncoder();
	const stream = new ReadableStream({
		async start(ctrl) {
			const emit = (obj: Record<string, unknown>) => ctrl.enqueue(enc.encode(JSON.stringify(obj) + '\n'));
			try {
				emit({ type: 'status', text: 'Loading Hub context…' });
				const exec = isExec(viewer);
				const [teams, subteams] = await Promise.all([
					all<{ id: number; name: string }>(env.DB, `SELECT id, name FROM teams WHERE archived = 0 ${exec ? '' : "AND kind != 'exec'"} ORDER BY name`).catch(() => []),
					all<{ id: number; team_id: number; name: string }>(env.DB, `SELECT s.id, s.team_id, s.name FROM subteams s JOIN teams t ON t.id = s.team_id WHERE s.archived = 0 AND t.archived = 0 ${exec ? '' : "AND t.kind != 'exec'"} ORDER BY s.name`).catch(() => [])
				]);
				const teamSummary = teams
					.map((t) => {
						const subs = subteams.filter((s) => s.team_id === t.id).map((s) => `${s.name} (subteam_id=${s.id})`);
						return `- ${t.name} (team_id=${t.id})${subs.length ? ` — subteams: ${subs.join(', ')}` : ''}`;
					})
					.join('\n');
				const allowed = availableTools(viewer).filter((t) => CORE_TOOLS.has(t.name));
				const schemaByName = new Map(allowed.map((t) => [t.name, t.inputSchema]));
				const tools = allowed.map((t) => ({ type: 'function', function: { name: t.name, description: t.description.slice(0, 260), parameters: t.inputSchema } }));
				const messages: Record<string, unknown>[] = [
					{
						role: 'system',
						content: `You are Badge, the upbeat assistant for Agentic AI UW, acting for ${viewer.name} (${viewer.role}).\nTeams:\n${teamSummary}\nRules: Concise (1-2 sentences). Use exact integer IDs. Only claim changes that succeeded. Include Markdown links like [Product Design](/teams/7).`
					},
					{ role: 'user', content: context ? `Context:\n${context}\n\nInstruction: ${prompt}` : prompt }
				];

				const steps: { tool: string; args: Record<string, unknown>; ok: boolean; summary: string }[] = [];
				let finalReply = '';
				let rpcId = 1;
				for (let round = 0; round < 5; round++) {
					emit({ type: 'status', text: round === 0 ? 'Planning…' : 'Reviewing results…' });
					const raw = (await env.AI!.run(MODEL, { messages, tools, max_tokens: 700 })) as AiRes;
					const msg = raw?.choices?.[0]?.message;
					const calls = msg?.tool_calls ?? raw?.tool_calls ?? [];
					const text = (msg?.content ?? raw?.response ?? '').trim();
					if (!calls.length) {
						finalReply = text || (steps.length ? 'Done.' : 'No action taken.');
						break;
					}
					messages.push({
						role: 'assistant',
						content: text,
						tool_calls: calls.map((c, i) => {
							const fnArgs = c.function?.arguments ?? c.arguments ?? {};
							return { id: c.id ?? `call_${round}_${i}`, type: 'function', function: { name: c.function?.name ?? c.name ?? '', arguments: typeof fnArgs === 'string' ? fnArgs : JSON.stringify(fnArgs) } };
						})
					});
					for (let i = 0; i < calls.length; i++) {
						const c = calls[i];
						const name = c.function?.name ?? c.name ?? '';
						const rawArgs = c.function?.arguments ?? c.arguments ?? {};
						let parsed: Record<string, unknown> = {};
						if (typeof rawArgs === 'string') { try { parsed = JSON.parse(rawArgs); } catch {} }
						else if (rawArgs && typeof rawArgs === 'object') parsed = rawArgs;
						const args = coerceArgs(parsed, schemaByName.get(name));
						const preview = Object.entries(args).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ').slice(0, 80);
						emit({ type: 'status', text: `Running ${name}(${preview})…` });
						const res = await handleMcpMessage(env, viewer, { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }, dispatch);
						const isErr = Boolean(res?.error) || Boolean((res?.result as { isError?: boolean } | undefined)?.isError);
						const resultText = res?.error
							? res.error.message
							: ((res?.result as { content?: { text?: string }[] } | undefined)?.content ?? []).map((x) => x.text ?? '').join('\n').slice(0, 2500);
						const step = { tool: name, args, ok: !isErr, summary: (preview ? `${preview} → ` : '') + (resultText.slice(0, 140) || (isErr ? 'Failed' : 'OK')) };
						steps.push(step);
						emit({ type: 'step', step });
						messages.push({ role: 'tool', tool_call_id: c.id ?? `call_${round}_${i}`, name, content: resultText || (isErr ? 'Error' : 'OK') });
					}
				}
				emit({ type: 'done', reply: finalReply || (steps.length ? `Completed ${steps.filter((s) => s.ok).length}/${steps.length} actions.` : 'Could not complete that request.'), steps });
			} catch (e) {
				emit({ type: 'error', message: e instanceof Error ? e.message : 'Hub AI failed.' });
			} finally {
				ctrl.close();
			}
		}
	});
	return new Response(stream, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' } });
};
