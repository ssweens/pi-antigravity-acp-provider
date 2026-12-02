import packageJson from "../package.json" with { type: "json" };

export const PACKAGE_VERSION = packageJson.version;
export const ANTIGRAVITY_ACP_VERSION = "1.1.1";
export const ACP_SDK_VERSION = packageJson.dependencies["@agentclientprotocol/sdk"];
export const ACP_PROTOCOL_VERSION = 1;
export const MANAGED_AUTH_MARKER = "pi-antigravity-acp:managed-by-antigravity";
export const PERMISSION_TOOL_NAME = "antigravity_acp_permission";
export const QUESTION_TOOL_NAME = "antigravity_acp_question";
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

/** How long `session/cancel` may take to settle a turn before its process is closed. */
export const CANCEL_GRACE_MS = 5_000;
/** Hidden custom message that starts the Pi turn showing a finished background turn's output. */
export const REJOIN_MESSAGE_TYPE = "antigravity-acp-rejoin";
export const REJOIN_TEXT = "Report the result of the Antigravity turn that finished in the background.";
export const PERMISSION_RESULT_KIND = "pi-antigravity-acp-permission-v1";
export const BRIDGED_TOOL_RESULT_KIND = "pi-antigravity-acp-tool-v1";
export const QUOTA_REQUEST_CHANNEL = "antigravity-acp:quota:request";
export const ERROR_DIAGNOSTIC_TYPE = "antigravity-acp:error";
export const DEFAULT_MAX_BINDINGS = 4;
export const DEFAULT_BINDING_IDLE_MS = 5 * 60_000;
