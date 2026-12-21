import type { Context, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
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

function setup(env: NodeJS.ProcessEnv = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-steer-")); roots.push(root);
	const log = path.join(root, "calls.jsonl"); fs.writeFileSync(log, "");
	const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({ ...options, command: process.execPath,
		args: [fakeAgent], env: { ...process.env, ...env, FAKE_AGENT_LOG_FILE: log } }));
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
