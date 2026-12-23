import { normalizeContext, type AssistantMessage, type Context, type Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { parseUsageQuota } from "../src/acp/usage-quota.js";
import { ACTIVITY_TOOL_NAME, QUOTA_REQUEST_CHANNEL, QUESTION_TOOL_NAME } from "../src/constants.js";
import { PERMISSION_TOOL_NAME } from "../src/runtime.js";
import {
	createFakeContext,
	createFakeExtensionApi,
	type FakeContext,
	type FakeExtensionApi,
	type FakeProviderRegistry,
} from "./helpers/fake-extension-api.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const usageReply = fs.readFileSync(new URL("./fixtures/usage-reply.md", import.meta.url), "utf8");
const now = 1_800_000_000_000;
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };
const user = (content: string, timestamp = 1): Context["messages"][number] => ({ role: "user", content, timestamp });

let root: string;
let log: string;
let registry: FakeProviderRegistry;
let loaded: Array<{ pi: FakeExtensionApi; ctx: FakeContext }>;
let connections: AntigravityAcpConnection[];

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-extension-"));
	fs.mkdirSync(path.join(root, "home"));
	fs.mkdirSync(path.join(root, "agent"));
	log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	// Never read or migrate a developer's real configuration.
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
	vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
	registry = new Map();
	loaded = [];
	connections = [];
});

afterEach(async () => {
	for (const { pi, ctx } of loaded.splice(0)) await pi.emit("session_shutdown", { reason: "quit" }, ctx);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

// Pi loads each extension instance with a fresh module graph.
async function load(sessionId: string, events?: FakeExtensionApi["api"]["events"]) {
	vi.resetModules();
	const { registerAntigravityAcp } = await import("../extensions/index.js");
	const pi = createFakeExtensionApi(registry);
	if (events) pi.api.events = events;
	registerAntigravityAcp(pi.api, (options) => {
		const connection = new AntigravityAcpConnection({ ...options, command: process.execPath,
			args: [fakeAgent], env: { ...process.env, FAKE_AGENT_LOG_FILE: log } });
		connections.push(connection);
		return connection;
	});
	const ctx = createFakeContext({ sessionId, cwd: root });
	loaded.push({ pi, ctx });
	return { pi, ctx };
}

// load() imports a fresh module graph; spy on that graph's runtime class.
async function spyQuota() {
	const { AntigravityRuntime } = await import("../src/runtime.js");
	return vi.spyOn(AntigravityRuntime.prototype, "quota");
}

function stream(messages: Context["messages"], sessionId: string, provider = registry.get("antigravity-acp")) {
	if (!provider) throw new Error("antigravity-acp provider is not registered");
	return provider.streamSimple(model, normalizeContext({ messages }), { sessionId, apiKey: "test-key" }).result();
}

const calls = (method: string) => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
	.map((line) => JSON.parse(line) as { method: string }).filter((entry) => entry.method === method);
const cards = (messages: AssistantMessage[]) => messages.flatMap((message) => message.content)
	.flatMap((block) => block.type === "toolCall" && block.name === ACTIVITY_TOOL_NAME ? [block.arguments] : []);

/** Continues after tool cards the way Pi's agent loop does. */
async function streamAll(prompt: string, sessionId: string, timestamp = 1): Promise<AssistantMessage[]> {
	const messages: Context["messages"] = [user(prompt, timestamp)];
	const replies: AssistantMessage[] = [];
	for (;;) {
		const reply = await stream(messages, sessionId);
		replies.push(reply);
		messages.push(reply);
		const toolCalls = reply.content.filter((block) => block.type === "toolCall");
		if (reply.stopReason !== "toolUse") return replies;
		for (const call of toolCalls) messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name,
			content: [{ type: "text", text: "placeholder" }], isError: false, timestamp });
	}
}

// Synthetic ACP processes only: no Google account or real agent actions.
describe("extension entry point", () => {
	it("registers the provider, permission tool, and commands", async () => {
		const { pi } = await load("parent");
		expect(registry.get("antigravity-acp")).toBe(pi.providers[0]);
		expect(pi.tools.has(PERMISSION_TOOL_NAME)).toBe(true);
		expect([...pi.commands.keys()]).toEqual(["antigravity-acp", "gemini-acp"]);
	});

	it("completes arguments on the existing commands without opening an ACP connection", async () => {
		const { pi, ctx } = await load("parent");
		for (const name of ["antigravity-acp", "gemini-acp"]) {
			const complete = pi.commands.get(name)!.getArgumentCompletions!;
			expect(await complete("tool-activity f")).toEqual([{ value: "tool-activity full", label: "full" }]);
			expect(await complete("doctor --v")).toEqual([{ value: "doctor --verbose", label: "--verbose" }]);
		}
		expect([...pi.commands.keys()]).toEqual(["antigravity-acp", "gemini-acp"]);
		expect(connections).toHaveLength(0);
		const items = (await pi.commands.get("antigravity-acp")!.getArgumentCompletions!("tool-activity o"))!;
		await pi.commands.get("antigravity-acp")!.handler(items[0]!.value, ctx as never);
		expect(ctx.ui.notify).toHaveBeenCalledWith("Antigravity tool activity: off", "info");
	});

	it("keeps the parent session usable after a child instance shuts down", async () => {
		await load("parent");
		const child = await load("child");
		const first = await stream([user("hello")], "parent");
		expect(first.stopReason).toBe("stop");

		await child.pi.emit("session_shutdown", { reason: "quit" }, child.ctx);

		const second = await stream([user("hello"), first, user("next", 2)], "parent");
		expect(second.stopReason).toBe("stop");
	});

	it("closes only the child's ACP process when the child shuts down", async () => {
		await load("parent");
		const child = await load("child");
		const first = await stream([user("hello")], "parent");
		await stream([user("hello")], "child");
		const [parentConnection, childConnection] = connections;

		await child.pi.emit("session_shutdown", { reason: "quit" }, child.ctx);

		await childConnection!.process.exited;
		expect(parentConnection!.process.alive).toBe(true);
		await stream([user("hello"), first, user("next", 2)], "parent");
		expect(connections).toHaveLength(2);
		expect(parentConnection!.process.alive).toBe(true);
	});

	it("resolves a permission parked through one instance with another instance's permission tool", async () => {
		const parent = await load("parent");
		const child = await load("child");
		const parked = await stream([user("request permission")], "parent", parent.pi.providers[0]);
		const call = parked.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing permission tool call");

		const ctx = createFakeContext({ sessionId: "child", selectAnswer: (labels) => labels[0] });
		const tool = child.pi.tools.get(PERMISSION_TOOL_NAME);
		if (!tool) throw new Error("missing permission tool");
		const result = await tool.execute("call", { requestId: call.id }, undefined, undefined, ctx as never);

		expect(result.details).toMatchObject({ requestId: call.id, optionId: "allow-once", cancelled: false });
	});

	it.each(["selected", "cancelled", "blocked", "headless"])("resumes a native question after its Pi selector is %s", async (outcome) => {
		const { pi, ctx } = await load("question-session");
		const messages = [user("native question")];
		const first = await stream(messages, "question-session");
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing question tool call");
		expect(call.name).toBe(QUESTION_TOOL_NAME);
		const tool = pi.tools.get(QUESTION_TOOL_NAME)!;
		ctx.ui.select.mockImplementation(async (_title: string, labels: string[]) => outcome === "cancelled" ? undefined
			: labels.includes("2. Blue") ? "2. Blue" : "Submit answers");
		Object.assign(ctx.ui, { input: vi.fn(async () => "") });
		const result = outcome === "blocked" ? { content: [{ type: "text" as const, text: "Blocked" }], details: undefined }
			: await tool.execute(call.id, call.arguments, undefined, undefined, { ...ctx, hasUI: outcome !== "headless" } as never);
		const final = await stream([...messages, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, content: result.content,
			isError: outcome === "blocked", timestamp: 2,
		}], "question-session");
		expect(final.stopReason).toBe("stop");
		expect(final.content).toEqual([{ type: "text", text: outcome === "selected" ? "Answer: 2" : "Answer: cancel" }]);
		const calls = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(calls.filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
		await expect(tool.execute(call.id, call.arguments, undefined, undefined, ctx as never)).rejects.toThrow("already answered");
	});

	it("shares one provider across loads and closes it when the last instance quits", async () => {
		const instances = [await load("a"), await load("b"), await load("c")];
		expect(new Set(instances.map(({ pi }) => pi.providers[0])).size).toBe(1);
		await stream([user("hello")], "a");
		await stream([user("hello")], "b");
		expect(connections.length).toBeGreaterThan(0);

		for (const { pi, ctx } of loaded.splice(0)) await pi.emit("session_shutdown", { reason: "quit" }, ctx);

		expect(connections.every((connection) => !connection.process.alive)).toBe(true);
	});

	it("reports process token totals without counting reasoning twice", async () => {
		const { pi, ctx } = await load("parent");
		await stream([user("usage single")], "parent");
		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);
		// Thought tokens are already part of output, so tokens= is input + output + cacheRead + cacheWrite.
		expect(ctx.ui.notify.mock.calls.at(-1)![0]).toContain(
			"Usage this process: turns=1 tokens=1200 input=600 output=200 reasoning=50 cacheRead=400",
		);
	});

	it("configures tool-activity via command arguments, interactive selector, and doctor output", async () => {
		const { pi, ctx } = await load("parent");
		const { loadConfig } = await import("../src/config.js");
		const command = pi.commands.get("antigravity-acp")!;

		expect(loadConfig().toolActivity).toBe("compact");
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const compactTurn = await streamAll("emit tool activity", "parent");
		// Text that follows a tool lands in a later message, so Pi shows it below the card.
		expect(compactTurn.map((message) => [message.stopReason, message.content.map((block) => block.type)])).toEqual([
			["toolUse", ["thinking", "toolCall"]],
			["stop", ["text"]],
		]);
		expect(cards(compactTurn)).toEqual([{ isUpdate: false, title: "pi_echo", kind: "other", status: "in_progress" }]);
		expect(calls("session/prompt")).toHaveLength(1);

		await command.handler("tool-activity off", ctx as never);
		expect(loadConfig().toolActivity).toBe("off");
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity tool activity: off", "info"]);

		const offTurn = await stream([user("emit tool activity")], "parent");
		const offThinking = offTurn.content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
		expect(offThinking).not.toContain("[Antigravity tool:");
		expect(cards([offTurn])).toEqual([]);

		const selectCtx = createFakeContext({
			sessionId: "parent",
			cwd: root,
			selectAnswer: (labels) => labels.find((label) => label.startsWith("full ")),
		});
		await command.handler("tool-activity", selectCtx as never);
		expect(loadConfig().toolActivity).toBe("full");

		const fullTurn = await streamAll("emit tool activity", "parent", 2);
		expect(JSON.stringify(fullTurn.map((message) => message.content.filter((block) => block.type === "thinking")))).not.toContain("Antigravity tool");
		expect(cards(fullTurn)).toEqual([
			{ isUpdate: false, title: "pi_echo", kind: "other", status: "in_progress" },
			{ isUpdate: true, title: "tc-1", status: "completed" },
		]);

		await command.handler("tool-activity invalid", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual([
			"Usage: /antigravity-acp tool-activity [off|compact|full]",
			"warning",
		]);

		await command.handler("doctor", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)![0]).toContain("Tool activity mode: full");
	});

	it("preserves existing updates and permissions subcommand behavior alongside tool-activity", async () => {
		const { pi, ctx } = await load("parent");
		const { loadConfig } = await import("../src/config.js");
		const command = pi.commands.get("antigravity-acp")!;

		await command.handler("tool-activity off", ctx as never);
		await command.handler("updates notify", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity runtime updates: notify", "info"]);
		await command.handler("permissions auto-edit", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity permission mode: auto-edit.", "info"]);
		expect(loadConfig()).toEqual({ permissions: "auto_edit", runtimeUpdates: "notify", toolActivity: "off" });
	});
});

describe("live quota", () => {
	it("shows the live quota above the process totals", async () => {
		const snapshot = parseUsageQuota(usageReply, now);
		const { pi, ctx } = await load("a");
		const quota = (await spyQuota()).mockResolvedValue(snapshot);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);
		expect(quota).toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Gemini Models: weekly 75% (resets 2026-01-12T18:00:00.000Z), 5h 90% (resets 2026-01-08T04:30:00.000Z)"),
			"info",
		);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Usage this process: turns=0"), "info");
		expect(ctx.ui.notify.mock.calls[0]![0]).not.toContain("not supplied");
	});

	it("labels groups without percentages as no percentage limits reported", async () => {
		const snapshot = {
			at: now,
			groups: [{ displayName: "Other", buckets: [] }],
		};
		const { pi, ctx } = await load("a");
		(await spyQuota()).mockResolvedValue(snapshot);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Other: no percentage limits reported"),
			"info",
		);
	});

	it("shows why the live quota is unavailable", async () => {
		const { pi, ctx } = await load("a");
		(await spyQuota()).mockRejectedValue(
			new AntigravityAcpError("protocol", "Antigravity /usage reply had no quota groups: Unable to retrieve quota status (backend unavailable)"),
		);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);

		const text = ctx.ui.notify.mock.calls.at(-1)![0] as string;
		expect(text).toContain("Antigravity quota: unavailable (");
		expect(text).toContain("Unable to retrieve quota status");
	});

	it("replies once with the live quota snapshot", async () => {
		const snapshot = parseUsageQuota(usageReply, now);
		const { pi } = await load("a");
		(await spyQuota()).mockResolvedValue(snapshot);

		const reply = vi.fn();
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		expect(reply).toHaveBeenCalledWith({ ok: true, quota: snapshot });
	});

	it("replies once with an error when the quota cannot be read", async () => {
		const { pi } = await load("a");
		(await spyQuota()).mockRejectedValue(
			new AntigravityAcpError("protocol", "Antigravity /usage reply had no quota groups: Unable to retrieve quota status (backend unavailable)"),
		);

		let callCount = 0;
		const reply = vi.fn(() => {
			callCount++;
			if (callCount === 1) throw new Error("listener error");
		});

		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reply).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith({
			ok: false,
			error: expect.stringContaining("Unable to retrieve quota status"),
		});
	});

	it("replies once when several instances share one event bus", async () => {
		const snapshot = parseUsageQuota(usageReply, now);
		const parent = await load("a");
		// Both instances share the runtime built by the first module graph.
		(await spyQuota()).mockResolvedValue(snapshot);
		const child = await load("b", parent.pi.api.events);

		const reply = vi.fn();
		parent.pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(reply).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith({ ok: true, quota: snapshot });

		// The surviving instance still answers once the other one stops listening.
		await child.pi.emit("session_shutdown", { reason: "reload" }, child.ctx);
		const next = vi.fn();
		parent.pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply: next });
		await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
	});

	it("ignores requests without a reply function", async () => {
		const { pi } = await load("a");
		const quota = (await spyQuota()).mockResolvedValue({ at: 0, groups: [] });

		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, {});
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply: "not-a-function" });

		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(quota).not.toHaveBeenCalled();
	});

	it("stops listening on session shutdown", async () => {
		const { pi, ctx } = await load("a");
		expect(pi.listeners.get(QUOTA_REQUEST_CHANNEL)).toHaveLength(1);

		await pi.emit("session_shutdown", { reason: "reload" }, ctx);

		expect(pi.listeners.get(QUOTA_REQUEST_CHANNEL)).toHaveLength(0);
	});
});

// Synthetic ACP processes only: no Google account or real agent actions.
describe("cancelling through the extension", () => {
	const turns = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { method: string; prompt?: unknown })
		.filter(({ method }) => method === "session/prompt" || method === "session/cancel");

	async function startBackground(sessionId: string, signal?: AbortSignal, prompt = "background work") {
		const provider = registry.get("antigravity-acp")!;
		const events = provider.streamSimple(model, normalizeContext({ messages: [user(prompt)] }),
			{ sessionId, apiKey: "test-key", ...(signal ? { signal } : {}) });
		for await (const event of events) {
			if (event.type === "text_delta") return { result: events.result() };
		}
		throw new Error(`turn ended before streaming: ${(await events.result()).errorMessage}`);
	}

	it("delivers Enter into the running turn once Pi has queued it", async () => {
		const { pi, ctx } = await load("steer");
		const { result } = await startBackground("steer");
		let settled = false;
		void result.then(() => { settled = true; });
		// A follow-up waits for the turn to end by design.
		ctx.hasPendingMessages.mockReturnValue(true);
		await pi.emit("input", { text: "later", source: "interactive", streamingBehavior: "followUp" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(settled).toBe(false);
		// The handler runs before Pi queues the message; nothing ends until it is queued.
		ctx.hasPendingMessages.mockReturnValue(false);
		await pi.emit("input", { text: "finish now", source: "interactive", streamingBehavior: "steer" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(settled).toBe(false);
		ctx.hasPendingMessages.mockReturnValue(true);
		const slice = await result;
		expect(slice.stopReason).toBe("stop");

		const final = await stream([user("background work"), slice, user("finish now", 2)], "steer");
		expect(final.content).toEqual([{ type: "text", text: "[steer: finish now]background done" }]);
		expect(turns().map(({ method }) => method)).toEqual(["session/prompt", "session/prompt"]);
	});

	it("leaves other providers' steers alone", async () => {
		const { pi, ctx } = await load("other");
		await startBackground("other");
		ctx.model.provider = "anthropic";
		ctx.hasPendingMessages.mockReturnValue(true);
		await pi.emit("input", { text: "hi", source: "interactive", streamingBehavior: "steer" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect((await (await sharedRuntime()).snapshot()).processes[0]?.turn).toBe("attached");
	});

	it("cancels on Escape in the UI and sends the correction as a new prompt", async () => {
		const { pi, ctx } = await load("cancel");
		await pi.emit("session_start", { reason: "startup" }, ctx);
		const controller = new AbortController();
		const { result } = await startBackground("cancel", controller.signal);
		controller.abort();
		const aborted = await result;
		expect(aborted.stopReason).toBe("aborted");
		await pi.emit("agent_settled", { aborted: true }, ctx);

		const next = await stream([user("background work"), aborted, user("finish now", 2)], "cancel");
		expect(next.content.filter((block) => block.type === "text")).toEqual([{ type: "text", text: "Hello" }]);
		expect(turns().map(({ method }) => method)).toEqual(["session/prompt", "session/cancel", "session/prompt"]);
		expect(turns()[2]?.prompt).toEqual([{ type: "text", text: "finish now" }]);
		expect(connections).toHaveLength(1);
		expect(pi.sendMessage).not.toHaveBeenCalled();
	});

	it("also cancels an active turn from the stop command", async () => {
		const { pi, ctx } = await load("stop");
		const command = pi.commands.get("antigravity-acp")!;
		await command.handler("stop", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["No Antigravity turn is running in this session.", "info"]);

		const { result } = await startBackground("stop");
		await command.handler("stop", ctx as never);
		expect((await result).stopReason).toBe("aborted");
		expect(turns().map(({ method }) => method)).toEqual(["session/prompt", "session/cancel"]);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity turn stopped.", "info"]);
		expect((await (await sharedRuntime()).snapshot()).processes[0]).toMatchObject({ alive: true, turn: "idle" });
	});
});

async function sharedRuntime() {
	const { acquireSharedRuntime } = await import("../src/shared-runtime.js");
	const shared = acquireSharedRuntime();
	shared.refs -= 1;
	return shared.runtime;
}

describe("shared runtime across code changes", () => {
	it("does not reuse a runtime built by other code under the same package version", async () => {
		const key = Symbol.for("pi-antigravity-acp:runtime");
		const { PACKAGE_VERSION } = await import("../src/constants.js");
		const stale = { runtime: { quota: vi.fn(), close: vi.fn(async () => undefined) }, provider: { id: "antigravity-acp" }, refs: 0, version: PACKAGE_VERSION };
		(globalThis as Record<symbol, unknown>)[key] = stale;
		const { pi } = await load("reloaded");
		expect(pi.handlers.get("agent_settled")).toHaveLength(1);
		expect(pi.providers[0]).not.toBe(stale.provider);
		expect(stale.runtime.close).toHaveBeenCalledTimes(1);
	});
});
