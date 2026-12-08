import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RoleAgent } from "./agents.ts";
import type { ExecCommand } from "./herdr-runner.ts";

// Rex's --ratio is the percentage given to the NEW block. Giving the new pane
// 20% keeps 80% for the caller, matching Herdr's 0.8 caller ratio.
const NEW_PANE_RATIO = "20";
const CAPTURE_LINES = 200;

export interface RexRunResult {
	surface: "rex";
	role: string;
	task: string;
	agentName: string;
	paneId: string;
	windowId?: string;
	sessionId?: string;
	reused: boolean;
	waited: boolean;
	keepOpen: boolean;
	closed: boolean;
	status?: string;
	output?: string;
	closeError?: string;
	message: string;
}

function parseJson(text: string): any {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function sanitizeName(value: string): string {
	let name = value.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	if (!/^[a-z]/.test(name)) name = `role-${name}`;
	return name.slice(0, 32) || `role-${randomUUID().slice(0, 6)}`;
}

function promptFile(agent: RoleAgent): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : "user";
	const dir = path.join(os.tmpdir(), `pi-role-agents-${uid}`, "prompts");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const digest = createHash("sha256").update(agent.systemPrompt).digest("hex").slice(0, 12);
	const filePath = path.join(dir, `${sanitizeName(agent.name)}-${digest}.md`);
	if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, agent.systemPrompt, { encoding: "utf8", mode: 0o600 });
	return filePath;
}

function buildPiArgs(agent: RoleAgent, printMode: boolean): string[] {
	const args: string[] = [];
	if (printMode) args.push("-p", "--no-session");
	args.push("--name", `${agent.name} (Rex)`);
	if (agent.model) args.push("--model", agent.model);
	if (agent.thinking) args.push("--thinking", agent.thinking);
	if (agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	else args.push("--no-tools");
	if (!agent.skills) args.push("--no-skills");
	if (!agent.contextFiles) args.push("--no-context-files");
	if (!agent.promptTemplates) args.push("--no-prompt-templates");
	args.push(agent.systemPromptMode === "append" ? "--append-system-prompt" : "--system-prompt", promptFile(agent));
	return args;
}

function tailLines(text: string, maxLines: number): string {
	const lines = text.split("\n");
	return lines.length > maxLines ? lines.slice(-maxLines).join("\n") : text;
}

async function findReusableBlock(
	exec: ExecCommand,
	label: string,
	cwd: string,
	windowId: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const listResult = await exec("rex", ["block", "ls", "-w", windowId, "--json"], { signal, timeout: 5000 });
	if (listResult.code !== 0) return undefined;
	const payload = parseJson(listResult.stdout);
	const blocks: any[] = Array.isArray(payload?.blocks) ? payload.blocks : [];

	for (const block of blocks) {
		if (block?.label !== label || typeof block?.block_id !== "string") continue;
		const procResult = await exec("rex", ["block", "call", "-b", block.block_id, "process"], { signal, timeout: 5000 });
		if (procResult.code !== 0) continue;
		const proc = parseJson(procResult.stdout);
		if (!proc?.child || proc.last_exit !== null) continue;
		const procCwd = proc?.foreground?.cwd;
		if (procCwd && path.resolve(procCwd) !== path.resolve(cwd)) continue;
		return block.block_id;
	}
	return undefined;
}

export async function runRexRole(options: {
	agent: RoleAgent;
	task: string;
	cwd: string;
	exec: ExecCommand;
	signal?: AbortSignal;
	wait?: boolean;
	timeoutMs?: number;
	direction?: "right" | "down";
	reuse?: boolean;
	keepOpen?: boolean;
}): Promise<RexRunResult> {
	const anchorBlock = process.env.REX_BLOCK;
	if (!anchorBlock) {
		throw new Error("Rex surface requires running Pi inside a Rex terminal pane (REX_BLOCK must be set).");
	}

	const { agent, task, cwd, exec, signal } = options;
	const wait = options.wait ?? true;
	const keepOpen = options.keepOpen ?? false;
	const timeoutMs = options.timeoutMs ?? 300_000;
	const reuse = options.reuse ?? true;

	const whoamiResult = await exec("rex", ["whoami", "--json"], { signal, timeout: 5000 });
	if (whoamiResult.code !== 0) {
		throw new Error(whoamiResult.stderr.trim() || "Could not connect to the Rex server (rex whoami failed).");
	}
	const whoami = parseJson(whoamiResult.stdout);
	const windowId: string | undefined = whoami?.window_id;
	const sessionId: string | undefined = whoami?.session_id;
	const anchorId: string = whoami?.block_id || anchorBlock;

	const windowSuffix = sanitizeName(windowId ? windowId.slice(-8) : anchorId.slice(-8));
	let agentName = sanitizeName(`${agent.name}-${windowSuffix}`);
	let paneId: string | undefined;
	let reused = false;

	// Interactive reuse is supported for non-waiting panes; waiting runs use
	// print mode (`pi -p`) so `rex wait` gets a clean process-exit signal.
	if (!wait && reuse && windowId) {
		const existing = await findReusableBlock(exec, agentName, cwd, windowId, signal);
		if (existing) {
			paneId = existing;
			reused = true;
		}
	}

	if (reused && paneId) {
		const sendResult = await exec("rex", ["send", "-b", paneId, task], { signal, timeout: 10_000 });
		if (sendResult.code !== 0) {
			throw new Error(sendResult.stderr.trim() || "Rex could not send task to existing pane.");
		}
		const enterResult = await exec("rex", ["send-key", "-b", paneId, "enter"], { signal, timeout: 5000 });
		if (enterResult.code !== 0) {
			throw new Error(enterResult.stderr.trim() || "Rex could not submit task in existing pane.");
		}
	} else {
		if (!reuse || wait) agentName = sanitizeName(`${agent.name}-${windowSuffix}-${randomUUID().slice(0, 6)}`);
		const splitDirection = options.direction === "down" ? "below" : "right";
		const splitArgs = [
			"split",
			"-b",
			anchorId,
			`--split=${splitDirection}`,
			"--ratio",
			NEW_PANE_RATIO,
			"--label",
			agentName,
			"--focus=false",
			"-c",
			cwd,
			"--json",
		];
		if (process.env.PATH) splitArgs.push("--env", "PATH");
		if (wait) splitArgs.push("--keep-open");
		splitArgs.push("--", "pi", ...buildPiArgs(agent, wait), "--", task);

		const createResult = await exec("rex", splitArgs, { signal, timeout: 15_000 });
		if (createResult.code !== 0) {
			throw new Error(createResult.stderr.trim() || createResult.stdout.trim() || "Rex could not create a split pane.");
		}
		const created = parseJson(createResult.stdout);
		paneId = Array.isArray(created?.block_ids) ? created.block_ids[0] : undefined;
		if (!paneId) {
			throw new Error(`Rex created a pane but returned no block id: ${createResult.stdout.trim()}`);
		}
	}

	let status: string | undefined;
	let output: string | undefined;
	let completed = false;

	if (wait) {
		const waitResult = await exec("rex", ["wait", paneId, "--for", `${timeoutMs}ms`, "--json"], {
			signal,
			timeout: timeoutMs + 10_000,
		});
		if (waitResult.code === 0) {
			status = "done";
			completed = true;
		} else {
			const combined = `${waitResult.stderr}\n${waitResult.stdout}`.toLowerCase();
			status = combined.includes("timed out") || combined.includes("timeout") ? "timeout" : `failed (exit ${waitResult.code})`;
		}

		const captureResult = await exec("rex", ["capture", "-b", paneId, "--trim", "--unwrap"], {
			signal,
			timeout: 10_000,
		});
		if (captureResult.code === 0) {
			output = tailLines(captureResult.stdout.trim(), CAPTURE_LINES);
		}
	}

	const shouldClose = completed && !keepOpen && !reused;
	let closed = false;
	let closeError: string | undefined;
	if (shouldClose) {
		const closeResult = await exec("rex", ["block", "close", paneId], { timeout: 5000 });
		closed = closeResult.code === 0;
		if (!closed) closeError = closeResult.stderr.trim() || closeResult.stdout.trim() || "Rex could not close the completed pane.";
	}

	const lifecycle = closed
		? " Captured its output and closed the completed pane."
		: completed && (keepOpen || reused)
			? " The completed pane remains open."
			: !wait
				? " The pane remains open because the call did not wait for completion."
				: status && status !== "done"
					? ` The pane remains open for inspection (${status}).`
					: "";

	return {
		surface: "rex",
		role: agent.name,
		task,
		agentName,
		paneId,
		windowId,
		sessionId,
		reused,
		waited: wait,
		keepOpen,
		closed,
		status,
		output,
		closeError,
		message: `${reused ? "Prompted existing" : "Started"} Rex agent ${agentName} in ${paneId}${wait ? ` and waited (${status ?? "done"})` : ""}.${lifecycle}${closeError ? ` Cleanup warning: ${closeError}` : ""}`,
	};
}
