import packageJson from "../package.json" with { type: "json" };

export const PACKAGE_VERSION = packageJson.version;
export const ANTIGRAVITY_ACP_VERSION = "1.1.1";
export const ACP_SDK_VERSION = packageJson.dependencies["@agentclientprotocol/sdk"];
export const ACP_PROTOCOL_VERSION = 1;
export const MANAGED_AUTH_MARKER = "pi-antigravity-acp:managed-by-antigravity";
export const PERMISSION_TOOL_NAME = "antigravity_acp_permission";
export const QUESTION_TOOL_NAME = "antigravity_acp_question";
/** Shows a tool agy already runs itself. Executing it does nothing. */
export const ACTIVITY_TOOL_NAME = "antigravity_tool";
/** Pi tools that exist for this provider and are never offered to agy. */
export const PROVIDER_TOOL_NAMES: ReadonlySet<string> = new Set([PERMISSION_TOOL_NAME, QUESTION_TOOL_NAME, ACTIVITY_TOOL_NAME]);
/** pi-delegate's tool, bridged to agy as `pi_delegate`. */
export const DELEGATE_TOOL_NAME = "delegate";
/**
 * agy's own subagents are invisible to Pi: no progress or completion reaches the client, and they
 * cannot be steered or stopped singly. When Pi's delegate tool is bridged, agy is told to use it.
 */
export const DELEGATION_POLICY = [
	"Subagent policy for this host:",
	"To delegate work to a subagent, call the `pi_delegate` tool of the `pi-bridge` MCP server, and use `pi_delegate_ctl` to wait for, check, steer or cancel that run.",
	"Do not call `invoke_subagent`, `define_subagent`, `manage_subagents` or `swarm`. The user works in Pi and cannot see, steer or stop subagents started with those tools.",
].join("\n");

/**
 * agy's model request can freeze for five minutes, and a message sent into the turn waits behind it.
 * After this much silence with nothing outstanding (95% of real gaps are shorter), a new message
 * restarts the worker instead. Background commands count as outstanding, so they are never lost.
 */
export const FROZEN_TURN_MS = 45_000;
/** The same silence without a new message: the worker is restarted once per turn and told to continue. */
export const FROZEN_RESTART_MS = 90_000;
/** How long `session/cancel` may take to settle a turn before its process is closed. */
export const CANCEL_GRACE_MS = 5_000;
export const PERMISSION_RESULT_KIND = "pi-antigravity-acp-permission-v1";
export const BRIDGED_TOOL_RESULT_KIND = "pi-antigravity-acp-tool-v1";
export const QUOTA_REQUEST_CHANNEL = "antigravity-acp:quota:request";
export const ERROR_DIAGNOSTIC_TYPE = "antigravity-acp:error";
export const DEFAULT_MAX_BINDINGS = 4;
export const DEFAULT_BINDING_IDLE_MS = 5 * 60_000;
