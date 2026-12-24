import type { Context, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { FROZEN_TURN_MS } from "../src/constants.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { AntigravityRuntime } from "../src/runtime.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];
const SESSION = "steer";
const WAIT = { timeout: 15_000, interval: 20 };
const roots: string[] = [];
const runtimes: AntigravityRuntime[] = [];
afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(env: NodeJS.ProcessEnv = {}, saved = false, frozenRestartMs?: number) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-steer-")); roots.push(root);
	const log = path.join(root, "calls.jsonl"); fs.writeFileSync(log, "");
	const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath,
		args: [fakeAgent], env: { ...process.env, ...env, FAKE_AGENT_LOG_FILE: log } }),
		"yolo", saved ? new AcpSessionStore(path.join(root, "sessions.json")) : undefined, frozenRestartMs ? { frozenRestartMs } : undefined);
	runtimes.push(runtime);
	const entries = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { method: string; prompt?: Array<{ type: string; text?: string }> });
	const methods = (name: string) => entries().filter((entry) => entry.method === name);
	const turns = () => entries().filter(({ method }) => method === "session/prompt" || method === "session/cancel");
	return { runtime, methods, turns };
}
type Messages = Context["messages"];
const user = (content: string, timestamp = 1): Messages[number] => ({ role: "user", content, timestamp });
const start = (runtime: AntigravityRuntime, messages: Messages, signal?: AbortSignal, withTools = false) =>
	runtime.stream(model, { messages, ...(withTools ? { tools } : {}) }, { sessionId: SESSION, apiKey: "test-key", ...(signal ? { signal } : {}) });
async function drain(writer: PiEventWriter) { for await (const _event of writer.stream) void _event; return writer.message; }
const text = (message: { content: Array<{ type: string; text?: string }> }) =>
	message.content.map((block) => block.type === "text" ? block.text : "").join("");
const streamed = (writer: PiEventWriter, expected: string) => vi.waitFor(() => expect(text(writer.message)).toContain(expected), WAIT);
/** Ends the stream once agy has finished the reply it is writing. */
const yielded = (runtime: AntigravityRuntime) => vi.waitFor(() => expect(runtime.yieldForSteer(SESSION)).toBe(true), WAIT);
const pid = async (runtime: AntigravityRuntime) => (await runtime.snapshot()).processes[0]?.pid;

// Synthetic ACP processes only: no Google account or real agent actions.
describe("ACP turn interruption", () => {
	it.each([250, 60_000])("releases Pi before cancel settles and sends the next prompt alone (ack delay %d ms)", async (delay) => {
		const { runtime, turns } = setup({ FAKE_CANCEL_DELAY_MS: String(delay) });
		const original = user("background work");
		const controller = new AbortController();
		const first = start(runtime, [original], controller.signal);
		await streamed(first, "started");
		const oldPid = await pid(runtime);

		controller.abort();
		expect(first.finished).toBe(true);
		const aborted = await drain(first);
		expect(aborted.stopReason).toBe("aborted");
		expect(text(aborted)).toBe("started ");

		const next = await drain(start(runtime, [original, aborted, user("finish now", 2)]));
		expect(next.stopReason).toBe("stop");
		expect(text(next)).toBe("Hello");
		expect(turns().map(({ method }) => method)).toEqual(["session/prompt", "session/cancel", "session/prompt"]);
		expect(turns()[2]?.prompt?.at(-1)).toEqual({ type: "text", text: "finish now" });
		if (delay === 250) {
			expect(await pid(runtime)).toBe(oldPid);
			expect(turns()[2]?.prompt).toHaveLength(1);
		} else {
			expect(await pid(runtime)).not.toBe(oldPid);
		}
	}, 15_000);

	it("resumes the conversation on a new worker after a cancel", async () => {
		const { runtime, methods } = setup({}, true);
		const original = user("background work");
		const controller = new AbortController();
		const first = start(runtime, [original], controller.signal);
		await streamed(first, "started");
		const oldPid = await pid(runtime);
		controller.abort();
		const aborted = await drain(first);

		const next = await drain(start(runtime, [original, aborted, user("hello", 2)]));
		expect(text(next)).toBe("Hello");
		expect(await pid(runtime)).not.toBe(oldPid);
		expect(methods("session/new")).toHaveLength(1);
		expect(methods("session/resume")).toHaveLength(1);
		expect(methods("session/prompt").at(-1)?.prompt).toEqual([{ type: "text", text: "hello" }]);
	});

	it("restarts a frozen turn for a new message instead of queueing behind it", async () => {
		const { runtime, turns, methods } = setup({}, true);
		const original = user("background work");
		const first = start(runtime, [original]);
		await streamed(first, "started");
		const quiet = vi.spyOn(AntigravityAcpConnection.prototype, "quietMs").mockReturnValue(FROZEN_TURN_MS);
		try {
			await yielded(runtime);
			const slice = await drain(first);
			const next = await drain(start(runtime, [original, slice, user("status?", 2)]));
			expect(text(next)).toBe("Hello");
			expect(turns().map(({ method }) => method)).toEqual(["session/prompt", "session/cancel", "session/prompt"]);
			expect(methods("session/resume")).toHaveLength(1);
			expect(turns()[2]?.prompt).toEqual([{ type: "text", text: "status?" }]);
		} finally { quiet.mockRestore(); }
	});

	it("restarts a frozen turn once and continues it without sending the request again", async () => {
		const limit = vi.spyOn(AntigravityAcpConnection.prototype, "limitSilence");
		try {
			const { runtime, methods } = setup({}, true, 300);
			const original = user("background work");
			const frozen = await drain(start(runtime, [original]));
			expect(frozen.stopReason).toBe("error");
			expect(frozen.errorMessage).toContain("timed out");
			expect(limit).toHaveBeenCalledTimes(1);

			// Pi's automatic retry repeats the request without the failed reply.
			const retry = await drain(start(runtime, [original]));
			expect(retry.stopReason).toBe("stop");
			expect(methods("session/new")).toHaveLength(1);
			expect(methods("session/resume")).toHaveLength(1);
			const sent = JSON.stringify(methods("session/prompt")[1]?.prompt);
			expect(sent).toContain("already given in this session");
			expect(sent).not.toContain("background work");
			// The limit applied again only once the continued turn had finished.
			expect(limit).toHaveBeenCalledTimes(2);
		} finally { limit.mockRestore(); }
	});

	it("keeps the conversation when Pi's tools change", async () => {
		const { runtime, methods } = setup({}, true);
		// Pi always sends instructions, so a tool change never adds or removes a message.
		const request = (messages: Messages, withTools: boolean) => drain(runtime.stream(model,
			{ systemPrompt: "RULES", messages, tools: withTools ? tools : [] }, { sessionId: SESSION, apiKey: "test-key" }));
		const first = await request([user("hello")], false);
		const next = await request([user("hello"), first, user("again", 2)], true);
		expect(next.stopReason).toBe("stop");
		expect(methods("session/new")).toHaveLength(1);
		expect(methods("session/prompt").at(-1)?.prompt).toEqual([{ type: "text", text: "again" }]);
	});

	it("sends queued steers into the running turn without cancelling its background work", async () => {
		const { runtime, methods } = setup();
		const original = user("background work");
		const first = start(runtime, [original]);
		await streamed(first, "started");
		const oldPid = await pid(runtime);

		await yielded(runtime);
		const slice = await drain(first);
		expect(slice.stopReason).toBe("stop");
		expect(runtime.yieldForSteer(SESSION)).toBe(false);

		const history = [original, slice, user("one", 2), user("finish now", 3)];
		const second = await drain(start(runtime, history));
		expect(second.stopReason).toBe("stop");
		expect(text(second)).toBe("[steer: finish now]background done");
		// The steers travel alone: the turn already holds the request and its own output.
		expect(methods("session/prompt")[1]?.prompt?.map((block) => block.text).join("")).toBe("one\n\nfinish now");
		expect(methods("session/cancel")).toHaveLength(0);
		expect(await pid(runtime)).toBe(oldPid);

		const next = await drain(start(runtime, [...history, second, user("hello", 4)]));
		expect(next.stopReason).toBe("stop");
		expect(methods("session/prompt")[2]?.prompt).toEqual([{ type: "text", text: "hello" }]);
	});

	it("does not cut into a reply agy is still writing", async () => {
		const { runtime, methods } = setup();
		const original = user("background work 600ms mid-reply");
		const first = start(runtime, [original]);
		await streamed(first, "started");
		expect(runtime.yieldForSteer(SESSION)).toBe(false);
		const whole = await drain(first);
		expect(text(whole)).toBe("started background done");
		const next = await drain(start(runtime, [original, whole, user("hello", 2)]));
		expect(text(next)).toBe("Hello");
		expect(methods("session/prompt")).toHaveLength(2);
	});

	it("keeps output that arrives between the stream ending and the steer", async () => {
		const { runtime, methods } = setup();
		const original = user("background work 300ms");
		const first = start(runtime, [original]);
		await streamed(first, "started");
		await yielded(runtime);
		const slice = await drain(first);
		await vi.waitFor(async () => expect((await runtime.snapshot()).processes[0]?.turn).toBe("idle"), WAIT);

		const second = await drain(start(runtime, [original, slice, user("hello", 2)]));
		expect(text(second)).toBe("background doneHello");
		expect(methods("session/prompt")[1]?.prompt).toEqual([{ type: "text", text: "hello" }]);
	});

	it("cancels the turn when a steered stream is aborted", async () => {
		const { runtime, turns } = setup();
		const original = user("background work");
		const first = start(runtime, [original]);
		await streamed(first, "started");
		await yielded(runtime);
		const slice = await drain(first);
		const controller = new AbortController();
		const second = start(runtime, [original, slice, user("status?", 2)], controller.signal);
		await streamed(second, "[steer: status?]");

		controller.abort();
		const aborted = await drain(second);
		expect(aborted.stopReason).toBe("aborted");
		const next = await drain(start(runtime, [original, slice, user("status?", 2), aborted, user("hello", 3)]));
		expect(text(next)).toBe("Hello");
		expect(turns().map(({ method }) => method)).toEqual(["session/prompt", "session/prompt", "session/cancel", "session/prompt"]);
	});

	it("delivers a batch of queued steers at Pi's tool boundary without cancelling", async () => {
		const { runtime, methods } = setup();
		const original = user("background work then bridge");
		const first = await drain(start(runtime, [original], undefined, true));
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing tool call");
		expect(call.name).toBe("echo");

		const next = await drain(start(runtime, [original, first,
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "echoed" }], isError: false, timestamp: 2 },
			user("one", 3), user("finish now", 4)], undefined, true));
		expect(next.stopReason).toBe("stop");
		expect(text(next)).toContain("[tool: echoed]");
		expect(text(next)).toContain("background done");
		expect(methods("session/prompt")[1]?.prompt?.map((block) => block.text).join("")).toBe("one\n\nfinish now");
		expect(methods("session/cancel")).toHaveLength(0);
	});
});
