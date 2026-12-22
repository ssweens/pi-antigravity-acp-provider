# Maintenance policy

## Supported versions

- Pi 1.5.x; the Pi development packages are pinned together to 1.5.2.
- Node.js 22.19.0 or newer. Node declarations track the 24.x line.
- ACP SDK 2.6.0 / protocol 1 (not experimental ACP v2), using the full-v1 `/unstable` entrypoint for draft usage and session lifecycle fields. Both stable configuration selectors and older official Antigravity model APIs are supported and validated.
- Host-provided Pi packages remain wildcard peers and are not bundled, following Pi's package contract. The README's compatibility statement defines tested support.

## Dependency updates

There is no CI and no automated dependency updates. Update `pi-ai`, `pi-coding-agent`, and `pi-tui` together to avoid mismatched versions.

Before landing, run `npm run check` (typecheck and tests); for dependency changes also run `npm run test:packed` and `npm audit --audit-level=moderate`. Audit findings describe dependency advisories, not proof that the provider exposes every affected code path. Do not use `npm audit fix --force` as a substitute for compatibility work.

Pi 1.5.2 pins patched Undici 8.12.3 and minimatch 11.0.3, so the former development-tree Undici override is no longer needed. The lockfile also selects patched `@hono/node-server` 2.1.6. These development dependencies do not patch a user's separately installed Pi host; keep the host's dependencies updated as well.

ACP SDK 2.x removes `ClientSideConnection`. The provider uses `client().onRequest(...).onNotification(...).connect(...)`, peer-context requests/notifications, and explicit SDK lifecycle shutdown. All protocol imports use `@agentclientprotocol/sdk/unstable` consistently because draft prompt usage and session lifecycle fields are not part of the default stable-only profile. This is still ACP v1, not draft v2; pin SDK updates and retain model-selection, usage, cancellation, permission and transport regression coverage. See [ACP-SDK-MIGRATION.md](ACP-SDK-MIGRATION.md).

TypeScript 7.0.2 is supported. The multiprocess session-store tests bundle the actual implementation with explicitly declared esbuild, avoiding removed compiler APIs while retaining independent process lock contention. Node 26 declarations are intentionally excluded until that runtime is supported.

## Profiles

`PI_CODING_AGENT_DIR` selects provider configuration and saved ACP bindings. Initial configuration migration copies only permission/update settings, preserves the source, and never overwrites an existing target. Sessions are not migrated. Antigravity's own credentials and managed runtime are still shared; a Pi profile is not an Antigravity account sandbox.

## Release checklist

1. Run `npm run check` from a clean install.
2. Bump `package.json` and the lockfile together and push to `main`.
3. Authenticated prompt/cancellation qualification is opt-in and must be explicitly requested.
