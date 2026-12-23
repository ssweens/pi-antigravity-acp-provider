import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Text, TruncatedText, type Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";

import type { AcpToolActivity } from "../src/acp/events.js";
import { ACTIVITY_TOOL_NAME } from "../src/constants.js";

type Card = Partial<Omit<AcpToolActivity, "type">>;

/** Entries written by 0.2.0 builds that showed cards outside the message; old sessions still have them. */
const LEGACY_ENTRY = "antigravity-acp-tool-activity";

export function registerToolCards(pi: ExtensionAPI): void {
	pi.registerTool({
		name: ACTIVITY_TOOL_NAME,
		label: "Antigravity",
		description: "Displays a tool that Antigravity runs itself. Emitted by the provider only; never call it.",
		parameters: Type.Object({
			title: Type.String(),
			isUpdate: Type.Optional(Type.Boolean()),
			kind: Type.Optional(Type.String()),
			status: Type.Optional(Type.String()),
			details: Type.Optional(Type.String()),
		}),
		async execute() {
			return { content: [{ type: "text", text: "Antigravity runs this tool itself; its output is not shown to Pi." }], details: undefined };
		},
		renderCall: (args, theme, { expanded }) => card(args as Card, expanded, theme),
		renderResult: () => new Container(),
	});
	pi.registerEntryRenderer<Card>(LEGACY_ENTRY, ({ data }, { expanded }, theme) => {
		if (!data?.title) return undefined;
		const box = new Box(1, 1, (line) => theme.bg("toolPendingBg", line));
		box.addChild(card(data, expanded, theme));
		return box;
	});
}

function card({ title = "tool", kind, status, details, isUpdate }: Card, expanded: boolean, theme: Theme): Component {
	const text = title.replace(/\t/gu, "    ");
	const breakAt = text.indexOf("\n");
	const shown = expanded || breakAt < 0 ? text : `${text.slice(0, breakAt).trimEnd()} …`;
	const action = kind === "execute"
		? theme.fg("toolTitle", theme.bold(shown.startsWith("$ ") ? shown : `$ ${shown}`))
		: kind === "read" && shown.startsWith("File ")
			? `${theme.fg("toolTitle", theme.bold("read"))} ${shown.slice(5)}`
			: theme.fg("toolTitle", theme.bold(shown));
	const state = status === "failed" ? ` · ${theme.fg("error", "failed")}`
		: isUpdate ? theme.fg("muted", ` · ${status === "completed" ? "completed" : "update"}`) : "";
	const header = `${theme.fg("muted", "Antigravity")}${state}  ${action}`;
	if (!expanded) return new TruncatedText(header, 0, 0);
	const output = details?.replace(/\t/gu, "    ").split("\n").map((line) => theme.fg("toolOutput", line)).join("\n");
	return new Text(output ? `${header}\n\n${output}` : header, 0, 0);
}
