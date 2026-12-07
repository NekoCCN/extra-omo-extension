import { pathToFileURL } from "node:url";
import { validReasoningId } from "./runtime.js";

const text = (value) => typeof value === "string"
  ? value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/(^|\s)(?:\/\S+|[a-zA-Z]:\\\S+|(?:https?|file):\/\/\S+)/g, "$1[redacted]").slice(0, 160)
  : null;
const choice = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;

function reasoningReport(input, override) {
  if (input == null && override === undefined) return {};
  const id = (value) => validReasoningId(value) ? value : null;
  return { reasoning: {
    configured: id(override ?? input?.configured),
    selected: id(input?.selected),
    match: choice(input?.match, ["unknown", "not_configured", "advertised", "not_advertised"], "unknown"),
    choices: Array.isArray(input?.choices) ? input.choices.filter((item) => validReasoningId(item?.id)).slice(0, 256)
      .map((item) => ({ id: item.id, label: text(item.label) || item.id })) : [],
  } };
}

function report(role, input, verify) {
  const model = input?.model;
  return {
    role,
    status: choice(input?.status, ["ready", "auth_required", "unavailable"], "unavailable"),
    backend: choice(input?.backend, ["generic", "agy", "codex", "claude", "qoder", "codebuddy", "qodercn"], null),
    requestedProtocol: [1, 2].includes(input?.requestedProtocol) ? input.requestedProtocol : null,
    negotiatedProtocol: [1, 2].includes(input?.negotiatedProtocol) ? input.negotiatedProtocol : null,
    stage: choice(input?.stage, ["initialize", "session", "options", "ready", "verify", "cleanup"], null),
    auth: choice(input?.auth, ["required", "unknown"], "unknown"),
    model: {
      configured: text(model?.configured),
      selected: text(model?.selected),
      match: choice(model?.match, ["unknown", "not_configured", "advertised", "not_advertised"], "unknown"),
      choices: Array.isArray(model?.choices) ? model.choices.slice(0, 256).map((item) => ({
        id: text(item?.id), label: text(item?.label),
      })) : [],
    },
    verification: verify === true ? choice(input?.verification, ["not_run", "passed", "failed"], "not_run") : "not_run",
    errorCode: Number.isSafeInteger(input?.errorCode) ? input.errorCode :
      choice(input?.errorCode, ["ACP_CANCELLED", "ACP_TURN_TIMEOUT", "ACP_CANCEL_UNCONFIRMED"], null),
  };
}

export async function checkAdapter({ role, modulePath, cwd, verify = false, modelOverride, reasoningOverride }) {
  let supportsModelOverride = false;
  let supportsReasoningOverride = false;
  const result = (health, reasoning) => ({
    supportsModelOverride, supportsReasoningOverride,
    health: { ...health, supportsReasoningOverride, ...reasoningReport(reasoning, reasoningOverride) },
  });
  try {
    const adapter = await import(pathToFileURL(modulePath).href);
    supportsModelOverride = adapter.adapterVersion === 2 && adapter.supportsModelOverride === true;
    supportsReasoningOverride = adapter.adapterVersion === 2 && adapter.supportsReasoningOverride === true;
    if (typeof adapter.probe !== "function" || (modelOverride !== undefined && !supportsModelOverride) ||
        (reasoningOverride !== undefined && !supportsReasoningOverride)) {
      return result({ role, status: "unsupported" });
    }
    const input = {
      cwd, verify, ...(modelOverride === undefined ? {} : { modelOverride }),
      ...(reasoningOverride === undefined ? {} : { reasoningOverride }),
    };
    const probe = await adapter.probe(input);
    return result(report(role, probe, verify), probe?.reasoning);
  } catch {
    // Adapter imports and probes can carry process, path or account data.
    return result({ role, status: "unavailable" });
  }
}
