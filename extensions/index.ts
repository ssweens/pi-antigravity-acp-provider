import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { inspectAntigravityAuth } from "../src/acp/antigravity.js";
import { describeCredentialStorage } from "../src/acp/credential-storage.js";
import { errorMessage } from "../src/acp/errors.js";
import { resolveAntigravityAcpEntry } from "../src/acp/process.js";
import {
	checkAntigravityAcpUpdate,
	inspectRuntimeSetup,
	updateAntigravityAcpRuntime,
} from "../src/acp/setup.js";
import {
	isPermissionMode,
	isRuntimeUpdateMode,
	isToolActivityMode,
	loadConfig,
	permissionModeLabel,
	savePermissionMode,
	saveRuntimeUpdateMode,
	saveToolActivityMode,
	type PermissionMode,
} from "../src/config.js";
import {
	ACP_PROTOCOL_VERSION,
	ACP_SDK_VERSION,
	PACKAGE_VERSION,
	QUOTA_REQUEST_CHANNEL,
	QUESTION_TOOL_NAME,
	REJOIN_MESSAGE_TYPE,
	REJOIN_TEXT,
} from "../src/constants.js";
import { PROVIDER_ID } from "../src/models.js";
import type { AntigravityQuotaSnapshot } from "../src/acp/usage-quota.js";
import {
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
	type AntigravityConnectionFactory,
	type PermissionToolResult,
} from "../src/runtime.js";
import { acquireSharedRuntime, releaseSharedRuntime } from "../src/shared-runtime.js";
import { runSetupWizard } from "../src/wizard.js";
import { answerQuestionForm } from "./elicitation.js";
import { completeAntigravityArguments } from "./command-completions.js";

export type { AntigravityQuotaSnapshot } from "../src/acp/usage-quota.js";

// Instances sharing an event bus all hear each request; the first to claim it replies. Pi loads every
// instance without a module cache, so the claims live on globalThis.
const CLAIMED_QUOTA_REQUESTS = Symbol.for("pi-antigravity-acp:quota-requests");
const claimSlots = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
const claimedQuotaRequests = (claimSlots[CLAIMED_QUOTA_REQUESTS] ??= new WeakSet());

const STATUS_KEY = "antigravity-acp";
const STEER_POLL_MS = 25;
const STEER_QUEUE_WAIT_MS = 3_000;

export default function antigravityAcpExtension(pi: ExtensionAPI): void {
	registerAntigravityAcp(pi);
}

export function registerAntigravityAcp(pi: ExtensionAPI, connectionFactory?: AntigravityConnectionFactory): void {
	const shared = acquireSharedRuntime(connectionFactory);
	const { runtime, provider } = shared;
	pi.registerProvider(provider);

	// Other extensions ask for quota with `{ reply }` and get exactly one `{ ok, quota | error }`.
	const unsubscribeQuota = pi.events.on(QUOTA_REQUEST_CHANNEL, (data) => {
		const reply = (data as { reply?: unknown } | undefined)?.reply;
		if (typeof reply !== "function" || claimedQuotaRequests.has(data as object)) return;
		claimedQuotaRequests.add(data as object);
		void runtime.quota(undefined).then(
			(quota) => ({ ok: true as const, quota }),
			(error: unknown) => ({ ok: false as const, error: errorMessage(error) }),
		).then((result) => {
			try {
				reply(result);
			} catch {
				// A failing listener must not get a second reply.
			}
		});
	});

	pi.registerTool({
		name: PERMISSION_TOOL_NAME,
		label: "Antigravity ACP Permission",
		description: "Presents an Antigravity ACP permission request to the user. Only call IDs emitted by the provider are valid.",
		parameters: Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const request = runtime.getPermission(params.requestId);
			if (!request) throw new Error("This Antigravity permission request is missing, expired, or already used");
			const labels = request.options.map(
				(option, index) => `${index + 1}. ${option.label} [${option.kind.replaceAll("_", " ")}]`,
			);
			let selected: string | undefined;
			try {
				selected = await ctx.ui.select(request.title, labels);
			} catch {
				// Print/RPC/headless modes deny when no interactive selector is available.
			}
			const selectedIndex = selected === undefined ? -1 : labels.indexOf(selected);
			const optionId = selectedIndex < 0 ? undefined : request.options[selectedIndex]?.id;
			const details: PermissionToolResult = {
				kind: PERMISSION_RESULT_KIND,
				requestId: request.id,
				...(optionId === undefined ? {} : { optionId }),
				cancelled: optionId === undefined,
			};
			return {
				content: [
					{
						type: "text",
						text: optionId === undefined ? "Permission denied." : `Permission decision recorded: ${selected}`,
					},
				],
				details,
			};
		},
	});

	pi.registerTool({
		name: QUESTION_TOOL_NAME,
		label: "Antigravity Question",
		description: "Answers a question emitted by Antigravity ACP. Only request IDs emitted by the provider are valid.",
		parameters: Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const form = runtime.getQuestion(params.requestId);
			if (!form) throw new Error("This Antigravity question is missing, expired, or already answered");
			const response = ctx.hasUI ? await answerQuestionForm(form, ctx.ui, signal) : { action: "cancel" as const };
			return { content: [{ type: "text", text: JSON.stringify(response) }], details: response };
		},
	});

	// A turn that Pi detached from (Escape) keeps running in agy. These hooks let a steer into a
	// running turn, show that a turn is still running, and bring its result back once it ends.
	let session: ExtensionContext | undefined;
	let steerPoll: ReturnType<typeof setTimeout> | undefined;
	const sessionId = () => session?.sessionManager.getSessionId();
	const setStatus = (text: string | undefined) => {
		if (session?.hasUI) session.ui.setStatus(STATUS_KEY, text);
	};
	const showBackgroundOutput = () => {
		if (!session?.isIdle()) return false;
		if (session.model?.provider === PROVIDER_ID) {
			// The provider answers this request itself with the buffered output; agy is not prompted.
			pi.sendMessage({ customType: REJOIN_MESSAGE_TYPE, content: REJOIN_TEXT, display: false }, { triggerTurn: true });
			return true;
		}
		// Another model is selected, so no Antigravity request can carry the reply: record it as is.
		const output = runtime.takeBackgroundOutput(session.sessionManager.getSessionId());
		if (output.trim()) pi.sendMessage({ customType: REJOIN_MESSAGE_TYPE, content: `Antigravity background turn result:\n\n${output}`, display: true });
		return true;
	};
	const unsubscribeBackground = runtime.onBackgroundTurnEnd((event) => {
		if (!session || event.piSessionId !== sessionId()) return;
		setStatus(undefined);
		if (event.error) session.ui.notify(`Antigravity background turn failed: ${event.error}`, "error");
		else if (event.stopped) session.ui.notify("Antigravity turn stopped.", "info");
		// A turn that ended between two stream slices is picked up by the request Pi is about to send.
		if (!event.detached) return;
		if (event.hasOutput && !showBackgroundOutput()) {
			session.ui.notify("The Antigravity background turn finished; its reply opens your next Antigravity response.", "info");
		} else if (!event.hasOutput && !event.error && !event.stopped) {
			session.ui.notify("The Antigravity background turn finished without further output.", "info");
		}
	});

	pi.on("input", (event, ctx) => {
		// Pi only delivers a steer once the provider stream ends, and a turn running agy's own
		// tools or subagents does not end. End the slice instead; agy keeps working and takes
		// the steer as a prompt into the same turn.
		if (event.streamingBehavior !== "steer" || ctx.model?.provider !== PROVIDER_ID) return;
		const id = ctx.sessionManager.getSessionId();
		clearTimeout(steerPoll);
		const deadline = Date.now() + STEER_QUEUE_WAIT_MS;
		// This handler runs before Pi queues the message, and the steer can land between two
		// slices: yield only once it is queued and a slice is streaming.
		const poll = () => {
			steerPoll = undefined;
			try {
				if (ctx.hasPendingMessages() && runtime.yieldForSteer(id)) return;
			} catch {
				return; // The session was replaced; its context is no longer usable.
			}
			if (Date.now() < deadline) steerPoll = setTimeout(poll, STEER_POLL_MS);
		};
		steerPoll = setTimeout(poll, STEER_POLL_MS);
	});

	pi.on("agent_settled", (event, ctx) => {
		session = ctx;
		const id = ctx.sessionManager.getSessionId();
		const state = runtime.settle(id);
		if (state === "running") {
			setStatus("agy: turn running in background");
			if (event.aborted) {
				ctx.ui.notify(
					"Detached from the Antigravity turn; it keeps running. Send a message to steer it, or /antigravity-acp stop to cancel it (this also stops its subagents).",
					"info",
				);
			}
			return;
		}
		setStatus(undefined);
		if (state === "output") showBackgroundOutput();
	});

	const commandDefinition = {
		description: "Set up, inspect, update, or configure Google Antigravity ACP",
		getArgumentCompletions: completeAntigravityArguments,
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const command = args.trim() || "doctor";
			if (command === "stop") {
				const stopped = await runtime.stopSession(ctx.sessionManager.getSessionId());
				if (!stopped) ctx.ui.notify("No Antigravity turn is running in this session.", "info");
				return;
			}
			if (command === "setup") {
				await runSetupWizard(ctx.ui, runtime);
				return;
			}
			if (command === "update" || command === "update-runtime") {
				const result = await updateAntigravityAcpRuntime((message) => ctx.ui.notify(message, "info"));
				ctx.ui.notify(
					result.changed
						? `Installed verified Antigravity ACP ${result.version}. Restart Pi to move active sessions to it.`
						: `Antigravity ACP ${result.version} is already the latest signed release.`,
					"info",
				);
				return;
			}
			if (command === "updates" || command.startsWith("updates ")) {
				const requested = command.slice("updates".length).trim();
				if (!requested) {
					ctx.ui.notify(`Antigravity runtime updates: ${loadConfig().runtimeUpdates}`, "info");
					return;
				}
				if (!isRuntimeUpdateMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp updates [automatic|notify|manual]",
						"warning",
					);
					return;
				}
				saveRuntimeUpdateMode(requested);
				ctx.ui.notify(`Antigravity runtime updates: ${requested}`, "info");
				return;
			}
			if (command === "logout" || command === "account" || command === "switch-account") {
				await runtime.logout();
				ctx.ui.notify(
					"Local Antigravity credentials and saved ACP sessions were cleared. Run /logout for the old Pi marker, then /login to choose the next account.",
					"info",
				);
				return;
			}
			if (command === "quota") {
				const quota = await runtime.quota(undefined).then(
					formatQuota,
					(error: unknown) => `Antigravity quota: unavailable (${errorMessage(error)})`,
				);
				ctx.ui.notify([quota, formatMetrics((await runtime.snapshot()).metrics)].join("\n"), "info");
				return;
			}
			if (command === "qualify") {
				await runSetupWizard(ctx.ui, runtime);
				return;
			}
			if (command === "permissions" || command.startsWith("permissions ")) {
				let requested = command.slice("permissions".length).trim().replaceAll("-", "_");
				if (!requested) {
					const choices = [
						"yolo — allow commands and edits automatically (default)",
						"auto-edit — allow edits automatically; commands may ask",
						"default — ask before sensitive operations",
					];
					const selected = await ctx.ui.select("Antigravity permission mode", choices);
					if (!selected) return;
					requested = selected.split(" ", 1)[0]!.replaceAll("-", "_");
				}
				if (!isPermissionMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp permissions [default|auto-edit|yolo]",
						"warning",
					);
					return;
				}
				const mode: PermissionMode = requested;
				await runtime.setPermissionMode(mode);
				savePermissionMode(mode);
				ctx.ui.notify(
					mode === "yolo"
						? "Antigravity permission mode: yolo. Commands and edits may run without confirmation."
						: `Antigravity permission mode: ${permissionModeLabel(mode)}.`,
					mode === "yolo" ? "warning" : "info",
				);
				return;
			}
			if (command === "tool-activity" || command.startsWith("tool-activity ")) {
				let requested = command.slice("tool-activity".length).trim().toLowerCase();
				if (!requested) {
					const choices = [
						"compact — show one line when an Antigravity tool starts (default)",
						"off — hide Antigravity tool activity in thinking blocks",
						"full — show all Antigravity tool calls, updates, and output details",
					];
					const selected = await ctx.ui.select("Antigravity tool activity", choices);
					if (!selected) return;
					requested = selected.split(" ", 1)[0]!;
				}
				if (!isToolActivityMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp tool-activity [off|compact|full]",
						"warning",
					);
					return;
				}
				runtime.setToolActivityMode(requested);
				saveToolActivityMode(requested);
				ctx.ui.notify(`Antigravity tool activity: ${requested}`, "info");
				return;
			}
			const verbose = command === "doctor --verbose";
			if (command !== "doctor" && command !== "status" && !verbose) {
				ctx.ui.notify(
					"Usage: /antigravity-acp [setup|doctor|status|stop|quota|update|updates|logout|account|qualify|permissions|tool-activity]",
					"warning",
				);
				return;
			}
			let entry: string;
			try {
				entry = resolveAntigravityAcpEntry();
			} catch (error) {
				entry = error instanceof Error ? error.message : String(error);
			}
			const snapshot = await runtime.snapshot(verbose);
			const auth = inspectAntigravityAuth();
			const setup = inspectRuntimeSetup();
			const update = setup.launch?.kind === "agy-cli"
				? undefined
				: await checkAntigravityAcpUpdate().catch(() => undefined);
			ctx.ui.notify(
				[
					`Antigravity ACP provider ${PACKAGE_VERSION}`,
					setup.launch?.kind === "agy-cli"
						? `Runtime: agy CLI ${setup.installedVersion ?? "unknown"}; ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`
						: `Runtime: installed=${setup.installedVersion ?? "external/unknown"} approved=${update?.approvedVersion ?? setup.approvedVersion} registry=${update?.latestVersion ?? "unavailable"} updates=${setup.updateMode}; ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`,
					`Antigravity server: ${entry}`,
					`Authentication: ${auth.status}${auth.authType ? ` (${auth.authType})` : ""}${auth.credentialStore ? ` [${auth.credentialStore}]` : ""}`,
					...(setup.launch?.kind === "agy-cli" ? [] : [`Credential storage (preflight): ${describeCredentialStorage()}`]),
					`Requested permission mode: ${permissionModeLabel(snapshot.permissionMode)}`,
					`Tool activity mode: ${snapshot.toolActivityMode}`,
					`Active bindings: ${snapshot.bindings}`,
					formatMetrics(snapshot.metrics),
					...snapshot.processes.flatMap((item) => [
						`• pid=${item.pid ?? "?"} generation=${item.generation} model=${item.modelId} confirmedMode=${item.confirmedPermissionMode} alive=${item.alive} turn=${item.turn} restored=${item.restored} agent=${item.agentVersion ?? "?"} mcpHttp=${item.mcpHttp} permission=${item.waitingForPermission} tools=${item.waitingForTools} ignoredStdoutNoise=${item.ignoredStdoutNoiseLines}`,
						`  omitted Pi tools: ${item.omittedTools.length ? item.omittedTools.map((tool) => `${tool.name} (${tool.reason})`).join("; ") : "none"}`,
						...(verbose && item.stderrTail ? [`  stderr (redacted): ${item.stderrTail}`] : []),
						...(item.diagnosticsPath ? [`  diagnostics: ${item.diagnosticsPath}`] : []),
					]),
				].join("\n"),
				"info",
			);
		},
	};
	pi.registerCommand("antigravity-acp", commandDefinition);
	pi.registerCommand("gemini-acp", {
		...commandDefinition,
		description: "Deprecated alias for /antigravity-acp",
	});

	pi.on("session_start", async (_event, ctx) => {
		session = ctx;
		// Detaching needs this instance to report on the turn and to stop it; headless runs cancel.
		runtime.setDetachOnAbort(ctx.sessionManager.getSessionId(), ctx.hasUI);
		if (loadConfig().runtimeUpdates !== "notify") return;
		if (inspectRuntimeSetup().launch?.kind === "agy-cli") return;
		try {
			const update = await checkAntigravityAcpUpdate();
			if (update.approvalPending) {
				ctx.ui.notify(
					`Antigravity ACP ${update.latestVersion} is published but is still awaiting a signed runtime manifest.`,
					"warning",
				);
			} else if (update.updateAvailable) {
				ctx.ui.notify(
					update.managed
						? `Antigravity ACP ${update.approvedVersion} is available. Run /antigravity-acp update.`
						: `Antigravity ACP ${update.approvedVersion} is available, but the selected external runtime must be updated manually.`,
					"info",
				);
			}
		} catch {
			// Update checks are advisory and must not interrupt Pi startup.
		}
	});

	pi.on("session_shutdown", async (event, ctx) => {
		unsubscribeQuota();
		unsubscribeBackground();
		clearTimeout(steerPoll);
		setStatus(undefined);
		session = undefined;
		await runtime.closeSession(ctx.sessionManager.getSessionId());
		await releaseSharedRuntime(shared, event.reason);
	});
}

function formatMetrics(metrics: {
	totals: {
		turns: number;
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
	};
	latestQuota?: { remaining?: number; limit?: number; resetAt?: string; tier?: string; model?: string };
}): string {
	const totalTokens =
		metrics.totals.input +
		metrics.totals.output +
		metrics.totals.cacheRead +
		metrics.totals.cacheWrite;
	const quota = metrics.latestQuota;
	return [
		`Usage this process: turns=${metrics.totals.turns} tokens=${totalTokens} input=${metrics.totals.input} output=${metrics.totals.output} reasoning=${metrics.totals.reasoning} cacheRead=${metrics.totals.cacheRead}`,
		...(quota
			? [`Latest quota: remaining=${quota.remaining ?? "unknown"}/${quota.limit ?? "unknown"} reset=${quota.resetAt ?? "unknown"} tier=${quota.tier ?? "unknown"} model=${quota.model ?? "unknown"}`]
			: []),
	].join("\n");
}

function formatQuota(snapshot: AntigravityQuotaSnapshot): string {
	return [
		"Antigravity quota:",
		...snapshot.groups.map((group) => `  ${group.displayName}: ${group.buckets.length
			? group.buckets.map((bucket) => `${bucket.window} ${Math.round(bucket.remainingFraction * 100)}%${bucket.resetTime ? ` (resets ${bucket.resetTime})` : ""}`).join(", ")
			: "no percentage limits reported"}`),
	].join("\n");
}
