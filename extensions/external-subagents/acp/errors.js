// Bounded, sanitized classification for ACP operation failures.
//
// The native runtime stores only the thrown error message for the parent
// model, so every failure is normalized to:
//   [TOKEN] backend=<backend> stage=<stage>: <fixed safe detail>
// No peer message, stderr, config value, partial output, or stack is
// included. Numeric peer codes are kept on `peerCode` for local probe
// translation only and never appear in the message.
// Cancellation codes are preserved exactly for runtime.js.

export const ACP_AUTH_REQUIRED = "ACP_AUTH_REQUIRED";
export const ACP_VERIFICATION_REQUIRED = "ACP_VERIFICATION_REQUIRED";
export const ACP_START_FAILED = "ACP_START_FAILED";
export const ACP_TRANSPORT_LOST = "ACP_TRANSPORT_LOST";
export const ACP_REQUEST_TIMEOUT = "ACP_REQUEST_TIMEOUT";
export const ACP_PROTOCOL_MISMATCH = "ACP_PROTOCOL_MISMATCH";
export const ACP_PROTOCOL_ERROR = "ACP_PROTOCOL_ERROR";
export const ACP_ATTRIBUTION_UNSUPPORTED = "ACP_ATTRIBUTION_UNSUPPORTED";
export const ACP_PERMISSION_DENIED = "ACP_PERMISSION_DENIED";
export const ACP_RPC_ERROR = "ACP_RPC_ERROR";
export const ACP_OPTION_REJECTED = "ACP_OPTION_REJECTED";
export const ACP_SETUP_FAILED = "ACP_SETUP_FAILED";
export const ACP_TURN_FAILED = "ACP_TURN_FAILED";
export const ACP_STEERING_FAILED = "ACP_STEERING_FAILED";
export const ACP_EMPTY_OUTPUT = "ACP_EMPTY_OUTPUT";
export const ACP_INVALID_OUTPUT = "ACP_INVALID_OUTPUT";
export const ACP_MODEL_MISMATCH = "ACP_MODEL_MISMATCH";
export const ACP_INVALID_STATE = "ACP_INVALID_STATE";
export const ACP_CLEANUP_FAILED = "ACP_CLEANUP_FAILED";
export const ACP_UNKNOWN = "ACP_UNKNOWN";

const BACKENDS = new Set(["generic", "agy", "codex", "claude", "qoder", "codebuddy", "qodercn"]);
const STAGES = new Set(["initialize", "session", "options", "prompt", "verify", "cleanup", "steering"]);
const CANCELLATION = new Set(["ACP_CANCELLED", "ACP_TURN_TIMEOUT", "ACP_CANCEL_UNCONFIRMED"]);
const MAX_DETAIL = 500;

function safeBackend(value) {
  return typeof value === "string" && BACKENDS.has(value) ? value : "generic";
}

function safeStage(value) {
  return typeof value === "string" && STAGES.has(value) ? value : "prompt";
}

function bounded(detail) {
  const text = typeof detail === "string" ? detail : "The backend operation failed.";
  return text.slice(0, MAX_DETAIL);
}

export function acpError(code, backend, stage, detail, peerCode) {
  const safeCode = typeof code === "string" && /^ACP_[A-Z_]+$/.test(code) ? code : ACP_UNKNOWN;
  const error = new Error(`[${safeCode}] backend=${safeBackend(backend)} stage=${safeStage(stage)}: ${bounded(detail)}`);
  error.code = safeCode;
  if (Number.isSafeInteger(peerCode)) error.peerCode = peerCode;
  return error;
}

function isAlreadyClassified(error) {
  return (
    error instanceof Error &&
    typeof error.code === "string" &&
    /^ACP_[A-Z_]+$/.test(error.code) &&
    typeof error.message === "string" &&
    error.message.startsWith(`[${error.code}] backend=`)
  );
}

// Throws for `detail` strings that are fixed, sanitized adapter messages.
// Raw peer text never reaches `error.message` (stdio replaces it with
// "ACP request failed"), so preserving the fixed wording is safe and
// keeps operation keywords for diagnostics.
export function classifyAcpError(error, context = {}) {
  const backend = safeBackend(context.backend);
  const stage = safeStage(context.stage);
  if (error?.name === "AbortError") return error;
  if (isAlreadyClassified(error)) return error;

  const peerCode = Number.isSafeInteger(error?.code) ? error.code : undefined;
  const message = error instanceof Error ? error.message : "";
  const code = error?.code;

  // Authentication precedence: peer -32000 at any operation boundary.
  if (peerCode === -32000) {
    return acpError(
      ACP_AUTH_REQUIRED,
      backend,
      stage,
      `Check authentication for the external backend ${backend}: this backend requires its own provider credentials and OMO login does not apply.`,
      peerCode,
    );
  }

  // Cancellation tokens keep their exact code and wording.
  if (typeof code === "string" && CANCELLATION.has(code)) {
    const detail = typeof message === "string" && message ? message : "The ACP turn was cancelled.";
    return acpError(code, backend, stage, detail);
  }

  // Any other peer RPC error stays sanitized: no peer message is echoed.
  if (peerCode !== undefined) {
    return acpError(ACP_RPC_ERROR, backend, stage, "The backend returned a request error.", peerCode);
  }

  if (message === "Unable to spawn ACP executable" || message.includes("Unable to spawn")) {
    return acpError(ACP_START_FAILED, backend, stage, "Unable to spawn the external backend executable.");
  }
  if (message === "ACP protocol version mismatch" || message.includes("version mismatch")) {
    return acpError(ACP_PROTOCOL_MISMATCH, backend, stage, "ACP protocol version mismatch: the backend negotiated a different protocol version than requested.");
  }
  if (message.includes("cannot deliver role instructions")) {
    return acpError(ACP_SETUP_FAILED, backend, stage, "ACP backend cannot deliver role instructions.");
  }
  if (message.includes("ACP session option not advertised") || message.includes("option not advertised")) {
    return acpError(ACP_OPTION_REJECTED, backend, stage, "ACP session option was not advertised by the backend.");
  }
  if (message === "Invalid ACP session" || message.includes("Invalid ACP session")) {
    return acpError(ACP_INVALID_OUTPUT, backend, stage, "Invalid ACP session response from the backend.");
  }
  if (message.includes("different selected model") || message.includes("wrong model")) {
    return acpError(ACP_MODEL_MISMATCH, backend, stage, "The backend reported a different selected model than configured. Refusing to run the wrong model.");
  }
  if (message.includes("did not complete successfully")) {
    return acpError(ACP_TURN_FAILED, backend, stage, "ACP turn did not complete successfully.");
  }
  if (message.includes("no assistant text")) {
    return acpError(ACP_EMPTY_OUTPUT, backend, stage, "ACP turn returned no assistant text.");
  }
  if (message.includes("steering was not injected")) {
    return acpError(ACP_STEERING_FAILED, backend, stage, "ACP steering was not injected into the active turn.");
  }
  if (message.includes("Unable to reap")) {
    return acpError(ACP_CLEANUP_FAILED, backend, stage, "Unable to reap ACP process; backend process reaping is uncertain.");
  }
  if (
    message === "ACP request timed out" ||
    message === "ACP write timed out" ||
    message.includes("timed out")
  ) {
    return acpError(ACP_REQUEST_TIMEOUT, backend, stage, "ACP request timed out before the backend responded.");
  }
  if (
    message.includes("transport closed") ||
    message.includes("process exited") ||
    message.includes("stdout ended") ||
    message.includes("stdin failed") ||
    message.includes("stdout failed") ||
    message.includes("ACP write failed")
  ) {
    return acpError(ACP_TRANSPORT_LOST, backend, stage, "ACP transport closed or the backend process exited unexpectedly.");
  }
  if (
    message.includes("Malformed") ||
    message.includes("frame exceeds") ||
    message.includes("notification handler") ||
    message.includes("message limit") ||
    message.includes("output limit") ||
    message.includes("update limit") ||
    message.includes("ACP v2") ||
    message.includes("steering capability missing") ||
    message.includes("JSON") ||
    message.includes("pending") ||
    message.includes("not JSON serializable") ||
    message.includes("Method not found")
  ) {
    return acpError(ACP_PROTOCOL_ERROR, backend, stage, "ACP protocol error: the backend sent malformed or incompatible data.");
  }
  if (
    message.includes("session is closed") ||
    message.includes("turn already active") ||
    message.includes("steering requires an active") ||
    message.includes("identity conflict") ||
    message.includes("steering delivery limit")
  ) {
    const detail = message && message.length <= MAX_DETAIL ? message : "The ACP session is not in a state that allows this operation.";
    return acpError(ACP_INVALID_STATE, backend, stage, detail);
  }

  return acpError(ACP_UNKNOWN, backend, stage, "The backend operation failed.");
}

// Attach cleanup uncertainty to an already-classified root failure.
// The root code is preserved and no reaping is claimed.
export function withCleanupUncertainty(error) {
  if (!(error instanceof Error)) return error;
  if (error.name === "AbortError") return error;
  error.reapUnconfirmed = true;
  const note = " Cleanup may not have completed; backend process reaping is uncertain.";
  if (error.message.includes("reaping is uncertain") || error.message.includes("may not have completed")) return error;
  const next = new Error(`${bounded(error.message)}${note}`.slice(0, MAX_DETAIL + note.length));
  next.code = error.code;
  next.reapUnconfirmed = true;
  if (error.remoteCleanupUnconfirmed) next.remoteCleanupUnconfirmed = true;
  if (Number.isSafeInteger(error.peerCode)) next.peerCode = error.peerCode;
  return next;
}

export function withRemoteCleanupUncertainty(error) {
  if (!(error instanceof Error)) return error;
  if (error.name === "AbortError") return error;
  error.remoteCleanupUnconfirmed = true;
  const note = " Remote session cleanup is uncertain; the ACP session/close receipt was not confirmed.";
  if (error.message.includes("Remote session cleanup is uncertain")) return error;
  const next = new Error(`${bounded(error.message)}${note}`.slice(0, MAX_DETAIL + note.length));
  next.code = error.code;
  next.remoteCleanupUnconfirmed = true;
  if (error.reapUnconfirmed) next.reapUnconfirmed = true;
  if (Number.isSafeInteger(error.peerCode)) next.peerCode = error.peerCode;
  return next;
}
