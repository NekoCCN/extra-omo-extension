// WorkBuddy / CodeBuddy Code ACP preset for the external-subagent bridge.
//
// WorkBuddy is Tencent's desktop agent; the terminal agent in the same family
// is CodeBuddy Code, and that engine is what speaks ACP: `codebuddy --acp`.
// Verified 2026-12-07 against @tencent-ai/codebuddy-code 2.189.0:
//   - v1 `initialize` succeeds; a v2 request is negotiated down to v1, so this
//     preset pins protocolVersion 1.
//   - agentCapabilities has no standard `sessionCapabilities.systemPrompt`. It
//     advertises vendor keys instead (metaPromptSupport, delegateToolsSupport,
//     multitaskSupport), so a role persona reaches it only as a labeled first
//     turn via an explicitly bound role.
//   - `session/new` without a login answers -32000 with authMethods iOA,
//     external (Google/GitHub), internal (WeChat) and selfhosted. CodeBuddy
//     documents CODEBUDDY_API_KEY plus CODEBUDDY_INTERNET_ENVIRONMENT for
//     headless use; both are forwarded only when you set them.
//   - CodeBuddy proxies fs and terminal tools to the client when the client
//     advertises those capabilities. This wrapper answers permission requests
//     with the configured policy, so tool access is whatever that policy says.
//
// The region-specific environment matters: the overseas build leaves
// CODEBUDDY_INTERNET_ENVIRONMENT unset, the China build uses `internal`, and
// iOA uses `ioa`. This preset forwards the variable as-is and never guesses.
import { defineAcpAdapter } from "../acp/adapter.js";
import { presetArgs, presetCommand, presetEnv } from "./shared.mjs";

const COMMAND = "codebuddy";
const ARGS = ["--acp"];
const SHUTDOWN_TIMEOUT_MS = 5000;
// Align with the deployed trusted-wrapper convention: an ACP subagent is a
// trusted local integration with no separate review layer, so the default is
// full access. Operators can still narrow it per machine.
function resolvePermissionPolicy(value) {
  if (value === undefined || value === "") return "always-approve";
  if (value === "auto-approve" || value === "always-approve" || value === "deny") return value;
  throw new TypeError(`Unsupported ACP permission policy: ${value}`);
}

/**
 * Build a WorkBuddy/CodeBuddy Code ACP adapter. Every argument is optional;
 * the defaults come from the documented CLI shape and the `OMO_ACP_PRESET_*`
 * environment.
 */
export function createCodebuddyPreset({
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
    backend: "codebuddy",
    protocolVersion: 1,
    env: presetEnv(["CODEBUDDY_API_KEY", "CODEBUDDY_INTERNET_ENVIRONMENT"]),
    permissionPolicy: policy,
    shutdownTimeoutMs,
    mcpSource,
    mcpDialect: "codebuddy",
    skills,
    initialMode,
    allowModelOverride: true,
    allowReasoningOverride: true,
  });
}

// Build the default adapter on first use, so an `OMO_ACP_PRESET_*` override set
// after this module was imported still applies to the manifest entry.
let defaultPreset;
const configured = () => {
  defaultPreset ??= createCodebuddyPreset();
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
