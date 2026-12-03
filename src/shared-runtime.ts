import type { Provider } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.js";
import { PACKAGE_VERSION } from "./constants.js";
import { createAntigravityProvider } from "./provider.js";
import { AntigravityRuntime, type AntigravityConnectionFactory } from "./runtime.js";

export interface SharedRuntime {
	runtime: AntigravityRuntime;
	provider: Provider<"antigravity-acp">;
	refs: number;
	version: string;
}

// Pi loads every extension instance without a module cache, so the record lives on globalThis.
const KEY = Symbol.for("pi-antigravity-acp:runtime");
const slots = globalThis as unknown as Record<symbol, SharedRuntime | undefined>;

/**
 * The package version alone is not enough: a reload or a git install can bring new code under the
 * same version, and reusing a runtime built by the old code would pair new hooks with old methods.
 */
const CODE_VERSION = `${PACKAGE_VERSION}+${sourceDigest()}`;

function sourceDigest(): string {
	const hash = createHash("sha256");
	const root = path.dirname(fileURLToPath(import.meta.url));
	const walk = (directory: string) => {
		for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const file = path.join(directory, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (/\.(?:ts|mjs|js)$/u.test(entry.name)) hash.update(file.slice(root.length)).update(fs.readFileSync(file));
		}
	};
	try { walk(root); } catch { return "unknown"; }
	return hash.digest("hex").slice(0, 16);
}

export function acquireSharedRuntime(connectionFactory?: AntigravityConnectionFactory): SharedRuntime {
	let shared = slots[KEY];
	if (shared?.version !== CODE_VERSION) {
		// A different package version never shares; an unreferenced old stack would otherwise leak.
		if (shared && shared.refs === 0) void shared.runtime.close();
		const config = loadConfig();
		const runtime = new AntigravityRuntime(connectionFactory, config.permissions, undefined, {
			toolActivityMode: config.toolActivity,
		});
		shared = { runtime, provider: createAntigravityProvider(runtime).provider, refs: 0, version: CODE_VERSION };
		slots[KEY] = shared;
	}
	shared.refs += 1;
	return shared;
}

// Children loaded without extensions stream through the runtime without a ref, so only quit closes it.
export async function releaseSharedRuntime(shared: SharedRuntime, reason: string): Promise<void> {
	shared.refs = Math.max(0, shared.refs - 1);
	if (shared.refs > 0 || reason !== "quit") return;
	if (slots[KEY] === shared) delete slots[KEY];
	await shared.runtime.close();
}
