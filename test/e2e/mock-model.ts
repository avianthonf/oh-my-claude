import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A scripted OpenAI-compatible chat-completions server. omp talks to it through an isolated agent dir
 * (PI_CODING_AGENT_DIR), so no E2E ever reaches a real model. One server serves the whole test process.
 */

export interface MockRequest {
	model?: string;
	messages: { role: string; content: unknown; tool_call_id?: string; tool_calls?: unknown }[];
	tools: string[];
	/** Text of the last user message ("" when there is none). */
	lastUser: string;
	/** True for omp's own side requests (no tools offered), e.g. composer predictions or titles. */
	side: boolean;
}

export type ToolCall = { tool: string; args: Record<string, unknown>; text?: string };
/** What the mock answers: plain text, one tool call (with optional leading text), or an HTTP error. */
export type Reply = string | ToolCall | { status: number; body?: string } | { delayMs: number; reply: Reply };
export type Responder = (req: MockRequest) => Reply | Promise<Reply>;

export const MOCK_PROVIDER = "omc-mock";
export const MOCK_KEY_ENV = "OMC_MOCK_KEY";
export const MOCK_KEY = "omc-mock-key";

/** Default script: "Reply with exactly: X" answers X; side requests answer "skip"; anything else "ok". */
const defaultResponder: Responder = (req) => {
	if (req.side) return "skip";
	const m = /Reply with exactly:\s*(.+)$/s.exec(req.lastUser);
	return m?.[1]?.trim() ?? "ok";
};

interface Mock {
	url: string;
	/** Agent dir omp runs with (PI_CODING_AGENT_DIR): holds models.yml, config.yml and the sessions. */
	agentDir: string;
	requests: MockRequest[];
	/** Replaces the responder for the next requests; `reset` restores the default script. */
	respond(fn: Responder): void;
	/** Replies to the next turn requests (not side or title requests) in order, then falls back to the responder. */
	queue(...replies: Reply[]): void;
	reset(): void;
	/** Requests the mock received whose last user message contains `needle`. */
	asked(needle: string): MockRequest[];
}

/** The text of a user message: a plain string, or the text parts of an array content. */
function userText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((p) => (p && typeof p === "object" && "text" in p && typeof p.text === "string" ? p.text : "")).join("\n");
}

let mock: Mock | undefined;
let stopper: (() => void) | undefined;
/** Agent dirs of stopped mocks: an omp still exiting (e.g. one a test killed) may write into one after removal. */
const stopped: string[] = [];

/** Stops the mock and removes its agent dir, and again any earlier one; the next `startMock` starts afresh. */
export function stopMock(): void {
	stopper?.();
	stopper = undefined;
	mock = undefined;
	for (const root of stopped) rmSync(root, { recursive: true, force: true });
}

/** Starts (once per process, or after `stopMock`) the mock server and its agent dir; returns the handle. */
export function startMock(): Mock {
	if (mock) return mock;
	const agentRoot = mkdtempSync(join(tmpdir(), "omc-mock-agent-"));
	const agentDir = join(agentRoot, "agent");
	mkdirSync(agentDir, { recursive: true });
	let responder: Responder = defaultResponder;
	let queued: Reply[] = [];
	const requests: MockRequest[] = [];

	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
				return Response.json({ data: [{ id: "mock-1" }] });
			}
			const body = (await req.json()) as {
				model?: string;
				messages: MockRequest["messages"];
				tools?: { function?: { name?: string } }[];
			};
			const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
			const request: MockRequest = {
				model: body.model,
				messages: body.messages,
				tools: (body.tools ?? []).map((t) => t.function?.name ?? "?"),
				lastUser: userText(lastUser?.content),
				side: !body.tools?.length,
			};
			requests.push(request);
			let reply: Reply;
			if (!request.side && !request.lastUser.trimStart().startsWith("<title-request>") && queued.length) reply = queued.shift() as Reply;
			else reply = await responder(request);
			while (typeof reply === "object" && reply !== null && "delayMs" in reply) {
				await Bun.sleep(reply.delayMs);
				reply = reply.reply;
			}
			if (typeof reply === "object" && reply !== null && "status" in reply) {
				return new Response(reply.body ?? JSON.stringify({ error: { message: "scripted failure" } }), {
					status: reply.status,
					headers: { "content-type": "application/json" },
				});
			}
			return new Response(sse(request.model ?? "mock-1", reply), { headers: { "content-type": "text/event-stream" } });
		},
	});

	// Unref'd: the mock must not keep a finished test process alive.
	server.unref();
	const url = `http://127.0.0.1:${server.port}/v1`;
	writeFileSync(
		join(agentDir, "models.yml"),
		[
			"providers:",
			`  ${MOCK_PROVIDER}:`,
			`    baseUrl: ${url}`,
			"    api: openai-completions",
			`    apiKey: ${MOCK_KEY_ENV}`,
			"    models:",
			"      - id: mock-1",
			"        name: Mock 1",
			"        reasoning: false",
			"        input: [text]",
			"        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
			"        contextWindow: 128000",
			"        maxTokens: 4096",
			"      - id: mock-2",
			"        name: Mock 2",
			"        reasoning: false",
			"        input: [text]",
			"        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}",
			"        contextWindow: 128000",
			"        maxTokens: 4096",
			"",
		].join("\n"),
	);
	// setupVersion matches Af's omp so the first-run wizard never blocks a session; enabledModels leaves only the mock selectable.
	writeFileSync(
		join(agentDir, "config.yml"),
		["modelRoles:", `  default: ${MOCK_PROVIDER}/mock-1`, "setupVersion: 3", "enabledModels:", `  - ${MOCK_PROVIDER}/mock-1`, `  - ${MOCK_PROVIDER}/mock-2`, "collab:", "  autoStart: view", ""].join("\n"),
	);

	// Every omp and daemon this process starts (daemon, tmux, PTY) inherits these.
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env[MOCK_KEY_ENV] = MOCK_KEY;

	stopper = () => {
		server.stop(true);
		rmSync(agentRoot, { recursive: true, force: true });
		stopped.push(agentRoot);
	};

	mock = {
		url,
		agentDir,
		requests,
		respond(fn) {
			responder = fn;
		},
		queue(...replies) {
			queued = [...queued, ...replies];
		},
		reset() {
			responder = defaultResponder;
			queued = [];
			requests.length = 0;
		},
		asked(needle) {
			return requests.filter((r) => r.lastUser.includes(needle));
		},
	};
	return mock;
}

/** Server-sent events for one assistant reply: text, or a tool call (streamed as one delta). */
function sse(model: string, reply: Exclude<Reply, { status: number } | { delayMs: number; reply: Reply }>): string {
	const base = { id: "mock", object: "chat.completion.chunk", created: 0, model };
	const frame = (choice: unknown, extra: object = {}) => `data: ${JSON.stringify({ ...base, ...extra, choices: [choice] })}\n\n`;
	const usage = `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`;
	const done = "data: [DONE]\n\n";
	if (typeof reply === "string") {
		return frame({ index: 0, delta: { role: "assistant", content: reply } }) + frame({ index: 0, delta: {}, finish_reason: "stop" }) + usage + done;
	}
	const lead = reply.text ? frame({ index: 0, delta: { role: "assistant", content: reply.text } }) : frame({ index: 0, delta: { role: "assistant" } });
	const call = frame({
		index: 0,
		delta: {
			tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 10)}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }],
		},
	});
	return lead + call + frame({ index: 0, delta: {}, finish_reason: "tool_calls" }) + usage + done;
}
