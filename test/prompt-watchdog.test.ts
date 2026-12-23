import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PromptWatchdog, SUBAGENT_IDLE_MS } from "../src/acp/prompt-watchdog.js";

afterEach(() => vi.useRealTimers());
function watchdog() {
	vi.useFakeTimers();
	const timeout = vi.fn();
	const watch = new PromptWatchdog(100, 1000, timeout);
	watch.arm();
	return { watch, timeout };
}
const update: SessionNotification = { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "progress" } } };
const tool = (status: "in_progress" | "completed" | "failed"): SessionNotification => ({ sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "t", status } });

describe("bounded prompt progress watchdog", () => {
	it("limits a silent subagent turn to 30 minutes, below the outstanding-tool window", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(10 * 60_000, 60 * 60_000, timeout);
		watch.arm();
		watch.noteUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "sub", status: "in_progress", title: "Run invoke_subagent" } } as SessionNotification);
		watch.noteUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "sub", status: "completed", title: "Run invoke_subagent" } } as SessionNotification);
		expect(SUBAGENT_IDLE_MS).toBe(30 * 60_000);
		vi.advanceTimersByTime(SUBAGENT_IDLE_MS - 1);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(true, SUBAGENT_IDLE_MS);
		watch.dispose();
	});

	it.each([
		["name", { name: "invoke_subagent", title: "Delegate" }],
		["title", { title: "Run invoke_subagent" }],
	])("keeps the work window after a subagent launch reported by %s", (_label, fields) => {
		const { watch, timeout } = watchdog();
		const launch = (status: "in_progress" | "completed") => ({ sessionId: "s", update: {
			sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update", toolCallId: "sub", status, ...fields,
		} }) as SessionNotification;
		watch.noteUpdate(launch("in_progress"));
		// agy completes the call at once and then stays silent while the subagent works.
		watch.noteUpdate(launch("completed"));
		watch.noteUpdate(update);
		vi.advanceTimersByTime(999);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(true, 1000);
		watch.dispose();
	});

	it("fails a prompt agy never starts well before the idle limit", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(1000, 5000, timeout, 100);
		watch.arm();
		vi.advanceTimersByTime(60);
		// A wedged worker still names the session.
		watch.noteUpdate({ sessionId: "s", update: { sessionUpdate: "session_info_update", title: "Title" } } as SessionNotification);
		vi.advanceTimersByTime(40);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it("counts silence as quiet only while nothing is outstanding", () => {
		const { watch } = watchdog();
		watch.noteUpdate(tool("in_progress"));
		vi.advanceTimersByTime(80);
		expect(watch.quietMs()).toBe(0);
		watch.noteUpdate(tool("completed"));
		vi.advanceTimersByTime(80);
		expect(watch.quietMs()).toBe(80);
		watch.dispose();
	});

	it("expects a prompt answer to a message that joins a running turn, unless work is outstanding", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(1000, 5000, timeout, 100);
		watch.noteUpdate(tool("in_progress"));
		watch.expectResponse();
		vi.advanceTimersByTime(900);
		expect(timeout).not.toHaveBeenCalled();
		watch.noteUpdate(tool("completed"));
		watch.expectResponse();
		vi.advanceTimersByTime(100);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it("uses the idle limit once agy has responded", () => {
		vi.useFakeTimers();
		const timeout = vi.fn();
		const watch = new PromptWatchdog(1000, 5000, timeout, 100);
		watch.arm();
		watch.noteUpdate(update);
		vi.advanceTimersByTime(999);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 1000);
		watch.dispose();
	});

	it("allows streaming beyond the former absolute deadline", () => {
		const { watch, timeout } = watchdog();
		for (let i = 0; i < 30; i++) { vi.advanceTimersByTime(90); watch.noteUpdate(update); }
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(100);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it.each(["hold", "beginPermission"] as const)("gives %s a longer finite inactivity budget", (kind) => {
		const { watch, timeout } = watchdog();
		const release = watch[kind]();
		vi.advanceTimersByTime(999);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(true, 1000);
		release(); watch.noteUpdate(update); vi.advanceTimersByTime(5000);
		expect(timeout).toHaveBeenCalledTimes(1);
		watch.dispose();
	});

	it.each(["completed", "failed"] as const)("tracks update-first native tools until %s", (status) => {
		const { watch, timeout } = watchdog();
		watch.noteUpdate(tool("in_progress"));
		vi.advanceTimersByTime(500);
		expect(timeout).not.toHaveBeenCalled();
		watch.noteUpdate(tool(status));
		vi.advanceTimersByTime(100);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it("times out a native tool that never reports completion", () => {
		const { watch, timeout } = watchdog();
		watch.noteUpdate(tool("in_progress"));
		vi.advanceTimersByTime(1000);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(true, 1000);
		watch.dispose();
	});

	it("keeps nested holds independent and releases idempotent", () => {
		const { watch, timeout } = watchdog();
		const a = watch.hold(), b = watch.hold();
		a(); a(); vi.advanceTimersByTime(500);
		expect(timeout).not.toHaveBeenCalled();
		b(); vi.advanceTimersByTime(100);
		expect(timeout).toHaveBeenCalledExactlyOnceWith(false, 100);
		watch.dispose();
	});

	it("disposes all state and ignores releases or updates from an old prompt", () => {
		const { watch, timeout } = watchdog();
		const release = watch.hold(); watch.noteUpdate(tool("in_progress")); watch.dispose();
		release(); watch.noteUpdate(update); watch.arm(); vi.advanceTimersByTime(5000);
		expect(timeout).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])("rejects invalid timeout %s", (ms) => {
		expect(() => new PromptWatchdog(ms, 1000, () => undefined)).toThrow(RangeError);
		expect(() => new PromptWatchdog(100, ms, () => undefined)).toThrow(RangeError);
	});
});
