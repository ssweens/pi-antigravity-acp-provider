import type { SessionNotification, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk/unstable";

export interface AcpToolActivity {
	type: "tool";
	isUpdate: boolean;
	title: string;
	kind?: ToolKind;
	status?: ToolCallStatus;
	details?: string;
}

export type AcpActivity =
	| { type: "text"; delta: string }
	| { type: "thought"; delta: string }
	| AcpToolActivity
	| { type: "plan"; text: string }
	| { type: "usage"; used: number }
	| { type: "unknown"; updateType: string };

export function mapSessionUpdate(notification: SessionNotification): AcpActivity[] {
	const update = notification.update;
	switch (update.sessionUpdate) {
		case "agent_message_chunk":
			return update.content.type === "text"
				? [{ type: "text", delta: update.content.text }]
				: [{ type: "unknown", updateType: `agent_message:${update.content.type}` }];
		case "agent_thought_chunk":
			return update.content.type === "text"
				? [{ type: "thought", delta: update.content.text }]
				: [{ type: "unknown", updateType: `agent_thought:${update.content.type}` }];
		case "tool_call":
		case "tool_call_update": {
			const details = toolContentText(update.content);
			return [{
				type: "tool",
				isUpdate: update.sessionUpdate === "tool_call_update",
				title: clean(update.title ?? "").trim() || clean(update.toolCallId).trim() || "tool",
				...(update.kind ? { kind: update.kind } : {}),
				...(update.status ? { status: update.status } : {}),
				...(details ? { details } : {}),
			}];
		}
		case "plan": {
			const lines = update.entries.map((entry) => `- [${entry.status}] ${clean(entry.content)}`);
			return lines.length ? [{ type: "plan", text: `\n[Antigravity plan]\n${lines.join("\n")}\n` }] : [];
		}
		case "usage_update":
			// Sent once per inference with the context size after it; session setup reports 0.
			return update.used > 0 ? [{ type: "usage", used: update.used }] : [];
		default:
			return [{ type: "unknown", updateType: update.sessionUpdate }];
	}
}

// Non-interactive clients still receive the plain activity they received before TUI cards.
export function toolActivityText(activity: AcpToolActivity, full: boolean): string {
	const { isUpdate, title, status, details } = activity;
	const label = full ? title : title.replace(/\s+/gu, " ");
	return `\n[Antigravity tool${isUpdate ? " update" : ""}: ${label}${status ? ` — ${status}` : ""}]\n${full && details ? `${details}\n` : ""}`;
}

function toolContentText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const output: string[] = [];
	for (const item of content.slice(0, 8)) {
		if (!item || typeof item !== "object") continue;
		const record = item as Record<string, unknown>;
		if (record.type === "diff") {
			const path = typeof record.path === "string" ? clean(record.path) : "file";
			output.push(`[diff: ${path}]`);
		} else if (record.type === "content") {
			const block = record.content as Record<string, unknown> | undefined;
			if (block?.type === "text" && typeof block.text === "string") {
				output.push(clean(block.text).slice(0, 2_000));
			}
		}
	}
	return output.join("\n").slice(0, 4_000);
}

function clean(value: string): string {
	return value.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "").slice(0, 2_000);
}
