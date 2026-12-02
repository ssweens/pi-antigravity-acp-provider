import type { Context, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { REJOIN_TEXT } from "../src/constants.js";
import { AntigravityRuntime, type BackgroundTurnEnd } from "../src/runtime.js";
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

function setup(env: NodeJS.ProcessEnv = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-steer-")); roots.push(root);
	const log = path.join(root, "calls.jsonl"); fs.writeFileSync(log, "");
	const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath,
		args: [fakeAgent], env: { ...process.env, ...env, FAKE_AGENT_LOG_FILE: log } }));
	runtimes.push(runtime);
	const entries = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { method: string; prompt?: Array<{ type: string; text?: string }> });
	const methods = (name: string) => entries().filter((entry) => entry.method === name);
	const ended: BackgroundTurnEnd[] = [];
	runtime.onBackgroundTurnEnd((event) => ended.push(event));
	return { runtime, methods, ended };
}
type Messages = Context["messages"];
const user = (content: string, timestamp = 1): Messages[number] => ({ role: "user", content, timestamp });
const start = (runtime: AntigravityRuntime, messages: Messages, signal?: AbortSignal, withTools = false) =>
	runtime.stream(model, { messages, ...(withTools ? { tools } : {}) }, { sessionId: SESSION, apiKey: "test-key", ...(signal ? { signal } : {}) });
async function drain(writer: PiEventWriter) { for await (const _event of writer.stream) void _event; return writer.message; }
const text = (message: { content: Array<{ type: string; text?: string }> }) =>
	message.content.map((block) => block.type === "text" ? block.text : "").join("");
const streamed = (writer: PiEventWriter, expected: string) => vi.waitFor(() => expect(text(writer.message)).toContain(expected), WAIT);
const pid = async (runtime: AntigravityRuntime) => (await runtime.snapshot()).processes[0]?.pid;

// Synthetic ACP processes only: no Google account or real agent actions.
describe("steering a running ACP turn", () => {
	it("ends the Pi slice and injects the steer into the same turn without cancelling it", async () => {
		const { runtime, methods } = setup();
		const first = start(runtime, [user("background work")]);
		await streamed(first, "started");
		const process = await pid(runtime);

		expect(runtime.canYieldForSteer(SESSION)).toBe(true);
		expect(runtime.yieldForSteer(SESSION)).toBe(true);
		const slice = await drain(first);
		expect(slice.stopReason).toBe("stop");
		expect(runtime.canYieldForSteer(SESSION)).toBe(false);
		expect((await runtime.snapshot()).processes[0]?.turn).toBe("detached");

		const second = await drain(start(runtime, [user("background work"), slice, user("finish now please", 2)]));
		expect(second.stopReason).toBe("stop");
		expect(text(second)).toBe("[steer: finish now please]background done");
		const prompts = methods("session/prompt");
		expect(prompts).toHaveLength(2);
		// The steer travels alone: the turn already holds the request and its own output.
		expect(prompts[1]?.prompt).toEqual([{ type: "text", text: "finish now please" }]);
		expect(methods("session/cancel")).toHaveLength(0);
		expect(await pid(runtime)).toBe(process);
		expect((await runtime.snapshot()).processes[0]?.turn).toBe("idle");

		const next = await drain(start(runtime, [user("background work"), slice, user("finish now please", 2), second, user("hello", 3)]));
		expect(next.stopReason).toBe("stop");
		expect(methods("session/prompt")[2]?.prompt).toEqual([{ type: "text", text: "hello" }]);
	});

	it("sends every queued steer of a batch", async () => {
		const { runtime, methods } = setup();
		const first = start(runtime, [user("background work")]);
		await streamed(first, "started");
		runtime.yieldForSteer(SESSION);
		const slice = await drain(first);
		const second = await drain(start(runtime, [user("background work"), slice, user("one", 2), user("finish now", 3)]));
		expect(second.stopReason).toBe("stop");
		expect(methods("session/prompt")[1]?.prompt?.map((block) => block.text).join("")).toBe("one\n\nfinish now");
	});

	it("holds a Pi tool call that arrives between slices and delivers a steer queued behind its result", async () => {
		const { runtime, methods } = setup({ FAKE_BRIDGE_DELAY_MS: "500" });
		const first = start(runtime, [user("background work then bridge")], undefined, true);
		await streamed(first, "started");
		expect(runtime.yieldForSteer(SESSION)).toBe(true);
		const slice = await drain(first);
		// Let the tool call reach the provider while no Pi stream is attached.
		await new Promise((resolve) => setTimeout(resolve, 1_200));

		const history: Messages = [user("background work then bridge"), slice, user("keep going", 2)];
		const second = await drain(start(runtime, history, undefined, true));
		expect(second.stopReason).toBe("toolUse");
		const call = second.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing tool call");
		expect(call.name).toBe("echo");

		const third = await drain(start(runtime, [...history, second,
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "echoed" }], isError: false, timestamp: 3 },
			user("finish now", 4)], undefined, true));
		expect(third.stopReason).toBe("stop");
		expect(text(third)).toContain("[tool: echoed]");
		expect(text(third)).toContain("background done");
		expect(methods("session/prompt").at(-1)?.prompt?.at(-1)?.text).toBe("finish now");
		expect(methods("session/cancel")).toHaveLength(0);
	});
});

describe("detaching from a running ACP turn", () => {
	it("cancels on abort unless the session can report on a detached turn", async () => {
		const { runtime, methods } = setup();
		const controller = new AbortController();
		const first = start(runtime, [user("background work")], controller.signal);
		await streamed(first, "started");
		controller.abort();
		expect((await drain(first)).stopReason).toBe("aborted");
		await vi.waitFor(() => expect(methods("session/cancel")).toHaveLength(1), WAIT);
	});

	it("leaves the turn running on abort and replays its result when it ends", async () => {
		const { runtime, methods, ended } = setup();
		runtime.setDetachOnAbort(SESSION, true);
		const controller = new AbortController();
		const first = start(runtime, [user("background work 700ms")], controller.signal);
		await streamed(first, "started");
		const process = await pid(runtime);
		controller.abort();
		const aborted = await drain(first);
		expect(aborted.stopReason).toBe("aborted");

		await vi.waitFor(() => expect(ended).toHaveLength(1), WAIT);
		expect(ended[0]).toEqual({ piSessionId: SESSION, hasOutput: true, detached: true, stopped: false });
		expect(methods("session/cancel")).toHaveLength(0);
		expect(await pid(runtime)).toBe(process);
		expect(runtime.settle(SESSION)).toBe("output");

		const history: Messages = [user("background work 700ms"), aborted, user(REJOIN_TEXT, 2)];
		const replay = await drain(start(runtime, history));
		expect(replay.stopReason).toBe("stop");
		expect(text(replay)).toBe("background done");
		// agy is not asked again for output it already produced.
		expect(methods("session/prompt")).toHaveLength(1);
		expect(runtime.settle(SESSION)).toBe("idle");

		const next = await drain(start(runtime, [...history, replay, user("hello", 3)]));
		expect(next.stopReason).toBe("stop");
		expect(methods("session/prompt")[1]?.prompt).toEqual([{ type: "text", text: "hello" }]);
		expect(await pid(runtime)).toBe(process);
	});

	it("takes a new message into the detached turn with the output Pi missed", async () => {
		const { runtime, methods, ended } = setup();
		runtime.setDetachOnAbort(SESSION, true);
		const controller = new AbortController();
		const first = start(runtime, [user("background work")], controller.signal);
		await streamed(first, "started");
		controller.abort();
		const aborted = await drain(first);
		expect(runtime.settle(SESSION)).toBe("running");
		expect((await runtime.snapshot()).processes[0]?.turn).toBe("detached");

		const second = await drain(start(runtime, [user("background work"), aborted, user("finish now", 2)]));
		expect(second.stopReason).toBe("stop");
		expect(text(second)).toBe("[steer: finish now]background done");
		expect(methods("session/prompt")).toHaveLength(2);
		expect(methods("session/cancel")).toHaveLength(0);
		expect(ended).toHaveLength(0);
	});

	it("stops a detached turn on request and keeps the process", async () => {
		const { runtime, methods, ended } = setup();
		runtime.setDetachOnAbort(SESSION, true);
		const controller = new AbortController();
		const first = start(runtime, [user("background work")], controller.signal);
		await streamed(first, "started");
		const process = await pid(runtime);
		controller.abort();
		const aborted = await drain(first);

		expect(await runtime.stopSession(SESSION)).toBe(true);
		expect(methods("session/cancel")).toHaveLength(1);
		expect(ended).toEqual([{ piSessionId: SESSION, hasOutput: false, detached: true, stopped: true }]);
		expect(await runtime.stopSession(SESSION)).toBe(false);
		const snapshot = await runtime.snapshot();
		expect(snapshot.processes[0]).toMatchObject({ pid: process, alive: true, turn: "idle" });

		const next = await drain(start(runtime, [user("background work"), aborted, user("hello", 2)]));
		expect(next.stopReason).toBe("stop");
		expect(await pid(runtime)).toBe(process);
	});
});
