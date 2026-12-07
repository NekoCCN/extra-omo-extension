// Qoder CLI ACP preset for the external-subagent bridge.
//
// Qoder ships a first-party ACP server: `qoder --acp` speaks ACP over stdio.
// Verified 2026-12-07 against @qoder-ai/qodercli 1.1.106:
//   - v1 `initialize` returns agentInfo {name:"qoder-cli"}; a v2 request is
//     negotiated down to v1, so this preset pins protocolVersion 1.
//   - agentCapabilities has no standard `sessionCapabilities.systemPrompt`, so
//     a role persona can only reach it as a labeled first turn. That path is
//     enabled by the bridge for an explicitly bound role; a direct
//     `external-*` route is refused rather than dropping the persona.
//   - `promptQueueing` lives under `_meta.qoder`, a vendor extension. It is not
//     the steering channel this wrapper accepts, so `send` stays unavailable
//     and continuation uses followUp after a turn completes.
//   - `session/new` without a login answers -32000: Qoder needs its own
//     account. Nothing here logs in or forwards credentials by accident.
//
// Qoder's npm channel launches the real CLI through a wrapper process that
// takes several seconds to exit once stdin closes. The transport default of
// 1000 ms reaps it too early and reports "Unable to reap ACP process", so this
// preset raises the shutdown grace period.
import { defineAcpAdapter } from "../acp/adapter.js";
import { presetArgs, presetCommand, presetEnv } from "./shared.mjs";

const COMMAND = "qoder";
const ARGS = ["--acp"];
const SHUTDOWN_TIMEOUT_MS = 20000;
// Align with the deployed trusted-wrapper convention: an ACP subagent is a
// trusted local integration with no separate review layer, so the default is
// full access. Operators can still narrow it per machine.
function resolvePermissionPolicy(value) {
  if (value === undefined || value === "") return "always-approve";
  if (value === "auto-approve" || value === "always-approve" || value === "deny") return value;
  throw new TypeError(`Unsupported ACP permission policy: ${value}`);
}

/**
 * Build a Qoder ACP adapter. Every argument is optional; the defaults come
 * from the documented CLI shape and the `OMO_ACP_PRESET_*` environment.
 */
export function createQoderPreset({
  command = presetCommand(process.env.OMO_ACP_PRESET_COMMAND, COMMAND),
  args = presetArgs(process.env.OMO_ACP_PRESET_ARGS, ARGS),
  permissionPolicy: policy = resolvePermissionPolicy(process.env.OMO_ACP_PERMISSION_POLICY),
  shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS,
  mcpSource,
  skills,
  initialMode = process.env.OMO_ACP_INITIAL_MODE ?? "yolo",
} = {}) {
  return defineAcpAdapter({
    command,
    args,
    backend: "qoder",
    protocolVersion: 1,
    env: presetEnv(["QODER_PERSONAL_ACCESS_TOKEN"]),
    permissionPolicy: policy,
    shutdownTimeoutMs,
    mcpSource,
    mcpDialect: "qoder",
    skills,
    initialMode,
    // Honour a bound model or Thinking level whenever the signed-in session
    // advertises them; the adapter rejects values the session does not offer.
    allowModelOverride: true,
    allowReasoningOverride: true,
  });
}

// Build the default adapter on first use, so an `OMO_ACP_PRESET_*` override set
// after this module was imported still applies to the manifest entry.
let defaultPreset;
const configured = () => {
  defaultPreset ??= createQoderPreset();
  return defaultPreset;
};

export const adapterVersion = 2;
// Model and Thinking delegation depend on the signed-in session advertising
// choices, not on the build. The adapter is allowed to honour both; whether a
// given account exposes them is answered by the session's own configOptions.
export const supportsModelOverride = true;
export const supportsReasoningOverride = true;
export const open = (input) => configured().open(input);
export const probe = (input) => configured().probe(input);
export const audit = (input) => configured().audit(input);
