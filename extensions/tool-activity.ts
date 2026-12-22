import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text, TruncatedText } from "@earendil-works/pi-tui";

import type { AcpToolActivity } from "../src/acp/events.js";

export const TOOL_ACTIVITY_ENTRY = "antigravity-acp-tool-activity";

const statusLabels = {
	pending: "Queued",
	in_progress: "Started",
	completed: "Completed",
	failed: "Failed",
} as const;

export function registerToolActivityRenderer(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<AcpToolActivity>(TOOL_ACTIVITY_ENTRY, ({ data }, { expanded }, theme) => {
		if (!data || data.type !== "tool") return undefined;
		const { title, kind, status, details, isUpdate } = data;
		const text = title.replace(/\t/gu, "    ");
		const breakAt = text.indexOf("\n");
		const preview = breakAt < 0 ? text : `${text.slice(0, breakAt).trimEnd()} …`;
		const label = theme.fg("muted", "Antigravity");
		const state = status ? statusLabels[status] : isUpdate ? "Update" : undefined;
		const stateLabel = state ? ` · ${theme.fg(status === "failed" ? "error" : "muted", state)}` : "";
		const action = (value: string) => kind === "execute"
			? theme.fg("toolTitle", theme.bold(value.startsWith("$ ") ? value : `$ ${value}`))
			: kind === "read" && value.startsWith("File ")
				? `${theme.fg("toolTitle", theme.bold("read"))} ${value.slice(5)}`
				: theme.fg("toolTitle", theme.bold(value));
		const background = status === "completed" ? "toolSuccessBg" : status === "failed" ? "toolErrorBg" : "toolPendingBg";
		const box = new Box(1, 1, (line) => theme.bg(background, line));
		const header = `${label}${stateLabel}  ${action(expanded ? text : preview)}`;
		box.addChild(expanded ? new Text(header, 0, 0) : new TruncatedText(header, 0, 0));
		if (expanded && details) {
			box.addChild(new Text(`\n${details.replace(/\t/gu, "    ").split("\n").map((line) => theme.fg("toolOutput", line)).join("\n")}`, 0, 0));
		}
		return box;
	});
}
