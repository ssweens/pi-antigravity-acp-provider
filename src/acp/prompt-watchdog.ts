import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";

const SUBAGENT_TOOL = "invoke_subagent";
/** No-progress limit for a turn whose subagent may still be working silently. */
export const SUBAGENT_IDLE_MS = 30 * 60_000;

/** agy's first response normally takes seconds (99% within 54 s over 381 logged prompts). A wedged
 * worker accepts a prompt and never runs it, so silence before any response has its own short limit. */
export const FIRST_RESPONSE_MS = 60_000;
const RESPONSES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

/** Progress, not total turn duration, bounds a prompt. Outstanding work gets
 * a longer but still finite inactivity window; a lost tool update cannot hang forever. */
export class PromptWatchdog {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private holds = 0;
	private permissions = 0;
	private readonly tools = new Set<string>();
	/** A subagent was launched in this turn and may still be working. */
	private subagents = false;
	private disposed = false;
	private fired = false;
	/** agy has started on the newest prompt, so that prompt must not be sent again. */
	responded = false;
	private lastUpdate = Date.now();

	constructor(
		private readonly idleMs: number,
		private readonly workIdleMs: number,
		private readonly onTimeout: (busy: boolean, timeoutMs: number) => void,
		private readonly firstResponseMs = idleMs,
	) {
		for (const value of [idleMs, workIdleMs]) {
			if (!Number.isFinite(value) || value <= 0 || value > 2_147_483_647) {
				throw new RangeError("Prompt inactivity timeouts must be positive finite timer durations");
			}
		}
	}

	arm(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		if (this.disposed || this.fired) return;
		const working = this.holds > 0 || this.permissions > 0 || this.tools.size > 0;
		const busy = working || this.subagents;
		const duration = working ? this.workIdleMs
			: this.subagents ? Math.max(this.idleMs, Math.min(this.workIdleMs, SUBAGENT_IDLE_MS))
			: this.responded ? this.idleMs : Math.min(this.idleMs, this.firstResponseMs);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.disposed || this.fired) return;
			this.fired = true;
			this.onTimeout(busy, duration);
		}, duration);
		this.timer.unref?.();
	}

	/** A newer prompt joined the turn: unless work is outstanding, agy has to answer it. */
	expectResponse(): void {
		this.responded = false;
		this.arm();
	}

	/** How long agy has sent nothing although no tool, background command, permission or subagent is outstanding. */
	quietMs(): number {
		const busy = this.holds > 0 || this.permissions > 0 || this.tools.size > 0 || this.subagents;
		return busy || this.disposed ? 0 : Date.now() - this.lastUpdate;
	}

	noteUpdate(notification: SessionNotification): void {
		if (this.disposed || this.fired) return;
		this.lastUpdate = Date.now();
		const update = notification.update;
		// agy names the session even when the prompt itself never runs; that is not a response.
		if (RESPONSES.has(update.sessionUpdate)) this.responded = true;
		else if (!this.responded) return;
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			// agy reports `invoke_subagent` completed as soon as the subagent starts, then sends
			// nothing until the subagent finishes (672 s of silence observed on agy 1.5.16). No
			// update marks its end, so the turn keeps a longer window until it is over.
			const name = (update as { name?: unknown }).name;
			if (name === SUBAGENT_TOOL || update.title === `Run ${SUBAGENT_TOOL}`) this.subagents = true;
			if (update.status === "completed" || update.status === "failed") this.tools.delete(update.toolCallId);
			else if (update.sessionUpdate === "tool_call" || update.status === "pending" || update.status === "in_progress") {
				this.tools.add(update.toolCallId);
			}
		}
		this.arm();
	}

	hold(): () => void {
		return this.acquire("holds");
	}

	beginPermission(): () => void {
		return this.acquire("permissions");
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.tools.clear();
		this.subagents = false;
		this.holds = this.permissions = 0;
	}

	private acquire(kind: "holds" | "permissions"): () => void {
		if (this.disposed || this.fired) return () => undefined;
		this[kind] += 1;
		this.responded = true;
		this.arm();
		let released = false;
		return () => {
			if (released || this.disposed || this.fired) return;
			released = true;
			this.lastUpdate = Date.now();
			this[kind] -= 1;
			this.arm();
		};
	}
}
