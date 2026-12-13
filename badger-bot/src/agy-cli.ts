// Runs Antigravity CLI (`agy`) headless inside Badger Bot's Cloudflare Sandbox
// container, authenticated with the user's Antigravity account (no API keys!)
// and bridging Discord/Hub/Brain tools over Streamable HTTP MCP.
import { type Sandbox, getSandbox } from "@cloudflare/sandbox";
import { parseGeminiCliOutput } from "./gemini-output.ts";
import { mcpBridgeToken } from "./mcp-bridge.ts";
import { ChatGPTError, type FunctionTool } from "./openai.ts";
import type { Turn } from "./prompt.ts";
import { toBase64 } from "./secrets.ts";

const AGY_BIN = "/root/.local/bin/agy";
const AGY_AUTH_KEY = "agy-auth.tar.gz";
const AGY_AUTH_RESTORED = "/tmp/.agy-auth-restored";
const AGY_LOGIN_CODE_FILE = "/tmp/.agy-login.code";
const AGY_LOGIN_LOG = "/tmp/.agy-login.log";
const SLEEP_AFTER = "10m";

export type AgyEnv = Env & {
	AGY_MODEL?: string;
};

function sandboxVm(env: Env) {
	return getSandbox(env.SANDBOX as DurableObjectNamespace<Sandbox>, "badge-agy", { sleepAfter: SLEEP_AFTER });
}

function shQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** True when an Antigravity CLI login archive has been saved to R2. */
export async function hasAgyAuth(env: Env): Promise<boolean> {
	try {
		const head = await env.WORKSPACE_BUCKET.head(AGY_AUTH_KEY);
		return Boolean(head && head.size > 0);
	} catch {
		return false;
	}
}

/** Ensures Antigravity CLI (`agy`) is installed in the Sandbox VM. */
async function ensureAgyInstalled(sandbox: Sandbox): Promise<void> {
	if ((await sandbox.exists(AGY_BIN)).exists) return;
	const install = await sandbox.exec(
		`curl -fsSL https://antigravity.google/cli/install.sh | bash`,
		{ timeout: 180_000 },
	);
	if (!install.success || !(await sandbox.exists(AGY_BIN)).exists) {
		throw new ChatGPTError("agy_install_failed", 0, (install.stderr || install.stdout).slice(0, 300));
	}
}

/** Restores persisted Antigravity CLI auth files from R2 into /root/.gemini. */
async function restoreAgyAuth(env: Env, sandbox: Sandbox): Promise<boolean> {
	if ((await sandbox.exists(AGY_AUTH_RESTORED)).exists) return true;
	const obj = await env.WORKSPACE_BUCKET.get(AGY_AUTH_KEY);
	if (!obj) return false;
	const b64 = toBase64(new Uint8Array(await obj.arrayBuffer()));
	await sandbox.writeFile("/tmp/agy-auth.b64", b64);
	const res = await sandbox.exec(
		`mkdir -p /root/.gemini && base64 -d /tmp/agy-auth.b64 | tar xz -C /root && rm -f /tmp/agy-auth.b64 && touch ${AGY_AUTH_RESTORED}`,
		{ timeout: 60_000 },
	);
	if (!res.success) {
		throw new ChatGPTError("agy_auth_restore_failed", 0, (res.stderr || res.stdout).slice(0, 300));
	}
	return true;
}

/** Saves /root/.gemini auth/config files into R2 so login survives Sandbox sleeps. */
export async function saveAgyAuth(env: Env, sandbox: Sandbox): Promise<number> {
	const packed = await sandbox.exec(
		`cd /root && tar czf /tmp/agy-auth.tgz --exclude='*.log' --exclude='brain/*' --exclude='tmp/*' .gemini/antigravity .gemini/antigravity-cli 2>/dev/null || tar czf /tmp/agy-auth.tgz --exclude='*.log' .gemini && base64 -w0 /tmp/agy-auth.tgz > /tmp/agy-auth-out.b64 && rm -f /tmp/agy-auth.tgz && stat -c %s /tmp/agy-auth-out.b64`,
		{ timeout: 60_000 },
	);
	if (!packed.success) {
		throw new Error(`Could not pack Antigravity auth: ${(packed.stderr || packed.stdout).slice(0, 300)}`);
	}
	const b64 = (await sandbox.readFile("/tmp/agy-auth-out.b64")).content.trim();
	await sandbox.exec("rm -f /tmp/agy-auth-out.b64").catch(() => {});
	const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
	await env.WORKSPACE_BUCKET.put(AGY_AUTH_KEY, bytes);
	await sandbox.exec(`touch ${AGY_AUTH_RESTORED}`).catch(() => {});
	return bytes.byteLength;
}

/**
 * Starts Antigravity CLI's official Remote SSH OAuth login inside the Sandbox VM
 * and returns the Google OAuth URL for the user to open in their browser.
 */
export async function startAgyLogin(env: Env): Promise<{ alreadySignedIn?: boolean; authUrl?: string; log?: string }> {
	const sandbox = sandboxVm(env);
	await ensureAgyInstalled(sandbox);
	const hadAuth = await restoreAgyAuth(env, sandbox).catch(() => false);

	// Only probe `agy models` if we already had saved auth.
	if (hadAuth) {
		const probe = await sandbox.exec(
			`PATH=/root/.local/bin:$PATH ${AGY_BIN} models </dev/null 2>&1`,
			{ timeout: 20_000 },
		);
		if (probe.success && /gemini-4-neon/i.test(probe.stdout)) {
			await saveAgyAuth(env, sandbox);
			return { alreadySignedIn: true };
		}
	}

	// Start interactive Remote SSH OAuth flow via python pty so agy prints the auth URL and polls a non-blocking code file.
	const helper = `
import os, pty, select, time
code_file = ${JSON.stringify(AGY_LOGIN_CODE_FILE)}
log_path = ${JSON.stringify(AGY_LOGIN_LOG)}
for p in (code_file, log_path):
    try: os.unlink(p)
    except FileNotFoundError: pass
env = os.environ.copy()
env["SSH_CONNECTION"] = "127.0.0.1 50000 127.0.0.1 22"
env["TERM"] = "xterm-256color"
env["PATH"] = "/root/.local/bin:" + env.get("PATH", "")
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(${JSON.stringify(AGY_BIN)}, [${JSON.stringify(AGY_BIN)}], env)
log = open(log_path, "wb", buffering=0)
start = time.time()
sent_enter = False
while time.time() - start < 900:
    r, _, _ = select.select([fd], [], [], 0.25)
    if fd in r:
        try:
            chunk = os.read(fd, 4096)
            if not chunk: break
            log.write(chunk)
            if not sent_enter and (b"Google" in chunk or b"Sign in" in chunk):
                time.sleep(0.3)
                os.write(fd, b"\\r")
                sent_enter = True
        except OSError:
            break
    if os.path.exists(code_file):
        try:
            data = open(code_file, "rb").read().strip()
            os.unlink(code_file)
            if data:
                os.write(fd, data + b"\\r")
        except OSError:
            pass
`;
	await sandbox.writeFile("/tmp/agy-login-driver.py", helper);
	await sandbox.exec(`pkill -f '[a]gy-login-driver.py' 2>/dev/null || true`, { timeout: 10_000 }).catch(() => {});
	await sandbox.startProcess("python3 /tmp/agy-login-driver.py");

	// Poll the PTY log up to 25s for the OAuth URL.
	let logText = "";
	for (let i = 0; i < 50; i++) {
		await new Promise((r) => setTimeout(r, 500));
		const read = await sandbox.exec(`cat ${AGY_LOGIN_LOG} 2>/dev/null || true`, { timeout: 10_000 });
		// Prefer the complete unwrapped URL embedded inside the OSC 8 hyperlink sequence.
		const oscMatch = read.stdout.match(/\x1b\]8;[^;\x07]*;(https:\/\/accounts\.google\.com\/[^\x07\s]+)\x07/);
		logText = read.stdout
			.replace(/\x1b\]8;[^;\x07]*;[^\x07]*\x07/g, "")
			.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
			.replace(/\r/g, "");
		const match = oscMatch ?? logText.match(/(https:\/\/accounts\.google\.com\/[^\s"'<>\x00-\x1f]+)/);
		if (match) {
			return { authUrl: match[1], log: logText.slice(-1000) };
		}
	}
	return { log: logText.slice(-1500) };
}

/** Completes the waiting Antigravity CLI Remote SSH OAuth flow with the pasted authorization code. */
export async function finishAgyLogin(env: Env, code: string): Promise<{ ok: boolean; expired?: boolean; bytes?: number; detail?: string }> {
	const sandbox = sandboxVm(env);
	const cleanCode = code.trim();
	if (!cleanCode) return { ok: false, detail: "Empty authorization code." };

	const alive = await sandbox.exec(`pgrep -f '[a]gy-login-driver.py' >/dev/null`, { timeout: 10_000 });
	if (!alive.success) {
		return { ok: false, expired: true, detail: "Login session expired (Sandbox slept or timed out). Start a new sign-in." };
	}

	await sandbox.writeFile(AGY_LOGIN_CODE_FILE, cleanCode);

	// Wait up to 25s for agy to finish exchanging the code and become authenticated.
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 2500));
		const probe = await sandbox.exec(
			`PATH=/root/.local/bin:$PATH ${AGY_BIN} models </dev/null 2>&1`,
			{ timeout: 20_000 },
		);
		if (probe.success && /gemini-4-neon/i.test(probe.stdout)) {
			await sandbox.exec(`pkill -f '[a]gy-login-driver.py' 2>/dev/null || true; rm -f ${AGY_LOGIN_CODE_FILE} ${AGY_LOGIN_LOG} /tmp/agy-login-driver.py`, { timeout: 10_000 }).catch(() => {});
			const bytes = await saveAgyAuth(env, sandbox);
			return { ok: true, bytes };
		}
	}
	const tail = await sandbox.exec(`tail -c 1200 ${AGY_LOGIN_LOG} 2>/dev/null || true`, { timeout: 10_000 });
	return { ok: false, detail: tail.stdout.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "") };
}

/** Formats system instructions + conversation turns into one clean prompt for headless `agy -p`. */
function formatPrompt(instructions: string, turns: Turn[], attachedPaths: string[], useMcp: boolean): string {
	const parts: string[] = [instructions.trim()];
	if (useMcp) {
		parts.push(
			"All Discord, Club Hub, Brain, Memory, and VFS tools are connected via your MCP server. Use those MCP tools to look up live facts and take actions instead of guessing.",
		);
	}
	if (turns.length === 1 && turns[0].role === "user") {
		parts.push(`\nUser request:\n${turns[0].text}`);
	} else {
		parts.push("\nConversation so far (reply to the latest user message):");
		for (const turn of turns) {
			parts.push(`\n### ${turn.role === "assistant" ? "Badge" : "User"}\n${turn.text}`);
		}
	}
	if (attachedPaths.length) {
		parts.push(
			`\nAttached files from the user were saved locally so you can inspect them directly:\n${attachedPaths.map((p) => `- ${p}`).join("\n")}`,
		);
	}
	return parts.join("\n").trim();
}

export interface McpBridgeHook {
	url: string;
	register(sessionId: string, tools: FunctionTool[]): void;
	unregister(sessionId: string): void;
}

/** Runs Antigravity CLI (`agy`) inside the Cloudflare Sandbox VM and returns its reply text. */
export async function askAgyCLI(options: {
	env: Env;
	instructions: string;
	turns: Turn[];
	functions?: FunctionTool[];
	timeoutMs: number;
	model?: string;
	mcp?: McpBridgeHook;
}): Promise<string> {
	const sandbox = sandboxVm(options.env);
	await ensureAgyInstalled(sandbox);
	const restored = await restoreAgyAuth(options.env, sandbox);
	if (!restored) {
		throw new ChatGPTError("not_signed_in", 401, "Antigravity CLI is not signed in inside the Sandbox VM. Run `npm run signin`.");
	}

	const sessionId = crypto.randomUUID();
	const shortId = sessionId.slice(0, 8);
	const mcpName = `badge-${shortId}`;
	const runDir = `/tmp/badge-run-${sessionId}`;
	const functions = options.functions ?? [];
	const useMcp = Boolean(options.mcp && functions.length > 0);
	const attachedPaths: string[] = [];

	const runHome = `${runDir}/home`;
	await sandbox.exec(`mkdir -p ${shQuote(runHome)} && [ -d /root/.gemini ] && cp -a /root/.gemini ${shQuote(`${runHome}/.gemini`)} || true`);

	try {
		// Decode any user-attached files so agy can inspect them.
		let fileIdx = 0;
		for (const turn of options.turns) {
			for (const file of turn.files ?? []) {
				const safeName = `${++fileIdx}-${file.filename.replace(/[^A-Za-z0-9._-]/g, "_")}`;
				const b64 = file.data.includes(",") ? file.data.split(",")[1] : file.data;
				const dest = `${runDir}/${safeName}`;
				await sandbox.writeFile(`${dest}.b64`, b64);
				await sandbox.exec(`base64 -d ${shQuote(`${dest}.b64`)} > ${shQuote(dest)} && rm -f ${shQuote(`${dest}.b64`)}`);
				attachedPaths.push(dest);
			}
		}

		// Register per-session authenticated Streamable HTTP MCP bridge inside isolated per-run HOME (never mutating shared /root/.gemini).
		const envPrefix = `HOME=${shQuote(runHome)} PATH=/root/.local/bin:$PATH`;
		if (useMcp && options.mcp) {
			const token = await mcpBridgeToken(options.env.DISCORD_BOT_TOKEN, sessionId);
			options.mcp.register(sessionId, functions);
			const addCmd = `${envPrefix} ${AGY_BIN} mcp add --type http --header ${shQuote(`Authorization: Bearer ${token}`)} ${shQuote(mcpName)} ${shQuote(`${options.mcp.url}/${sessionId}`)} </dev/null`;
			await sandbox.exec(addCmd, { timeout: 20_000 });
		}

		const prompt = formatPrompt(options.instructions, options.turns, attachedPaths, useMcp);
		await sandbox.writeFile(`${runDir}/prompt.txt`, prompt);

		const model = (options.model || (options.env as AgyEnv).AGY_MODEL || "gemini-4-neon-medium").trim();
		const timeoutSec = Math.max(30, Math.floor(options.timeoutMs / 1000));
		const cmd = `${envPrefix} TERM=dumb NO_COLOR=1 ${AGY_BIN} -p "$(cat ${shQuote(`${runDir}/prompt.txt`)})" --model ${shQuote(model)} --dangerously-skip-permissions --disable-slash-commands --print-timeout ${timeoutSec}s --output-format json </dev/null`;
		const result = await sandbox.exec(cmd, { cwd: runDir, timeout: options.timeoutMs });

		const parsed = parseGeminiCliOutput(result.stdout, result.stderr);
		if (parsed.error === "agy_not_signed_in") {
			throw new ChatGPTError("sign_in_again", 401, "Antigravity CLI session expired. Run `npm run signin`.");
		}
		if (parsed.error === "agy_quota") {
			throw new ChatGPTError("subscription_sharing_usage_limit_exceeded", 429, result.stderr.slice(0, 300));
		}
		if (parsed.error) {
			throw new ChatGPTError("agy_cli_failed", result.exitCode, parsed.error.slice(0, 300));
		}
		if (!result.success && !parsed.text) {
			throw new ChatGPTError("agy_cli_failed", result.exitCode, (result.stderr || result.stdout).slice(0, 300));
		}
		return parsed.text;
	} finally {
		if (useMcp && options.mcp) {
			options.mcp.unregister(sessionId);
		}
		await sandbox.exec(`rm -rf ${shQuote(runDir)}`).catch(() => {});
	}
}
