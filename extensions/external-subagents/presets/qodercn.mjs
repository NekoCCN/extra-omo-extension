// Qoder CLI CN ACP preset for the external-subagent bridge.
//
// Same agent family as `qoder`, different account system and a different
// package: @qodercn-ai/qoderclicn, command `qodercn`. Verified 2026-12-07:
//   - `--acp` works even though `qodercn --help` never lists the flag.
//   - initialize returns agentInfo {name:"qoder-cli-cn",version:"1.1.106"}.
//   - The portable mcpServers shape is rejected (-32602) exactly like the
//     international build, so it shares the `qoder` MCP dialect.
//   - Unlike the international build, its ACP surface is NOT a placeholder:
//     session/new advertises 16 selectable models with a real `model` option,
//     so model delegation genuinely works here.
//   - Login persists to ~/.qoder-cn/.auth/user, so a probe in a fresh process
//     stays authenticated once the user has signed in.
import { defineAcpAdapter } from "../acp/adapter.js";
import { presetArgs, presetCommand, presetEnv } from "./shared.mjs";

const COMMAND = "qodercn";
const ARGS = ["--acp"];
const SHUTDOWN_TIMEOUT_MS = 20000;

// Same convention as the deployed trusted wrappers: no review layer, full
// access by default, narrowable per machine.
function resolvePermissionPolicy(value) {
  if (value === undefined || value === "") return "always-approve";
  if (value === "auto-approve" || value === "always-approve" || value === "deny") return value;
  throw new TypeError(`Unsupported ACP permission policy: ${value}`);
}

export function createQoderCnPreset({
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
    backend: "qodercn",
    protocolVersion: 1,
    env: presetEnv(["QODERCN_PERSONAL_ACCESS_TOKEN"]),
    permissionPolicy: policy,
    shutdownTimeoutMs,
    mcpSource,
    mcpDialect: "qoder",
    skills,
    initialMode,
    // Authenticated sessions advertise both `model` and `reasoning_effort`, so
    // a bound model and a bound Thinking level can both be honoured. The
    // option list only appears once the CLI is signed in with quota; before
    // that the same binary falls back to a single placeholder model.
    allowModelOverride: true,
    allowReasoningOverride: true,
  });
}

let defaultPreset;
const configured = () => {
  defaultPreset ??= createQoderCnPreset();
  return defaultPreset;
};

export const adapterVersion = 2;
export const supportsModelOverride = true;
export const supportsReasoningOverride = true;
export const open = (input) => configured().open(input);
export const probe = (input) => configured().probe(input);
export const audit = (input) => configured().audit(input);
