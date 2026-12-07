// allow: SIZE_OK — the per-session wire lifecycle and cancellation state are coupled.
//
// Manifest modules export { adapterVersion, open } plus any opted-in
// capability flags and probe from defineAcpAdapter(...).
// stdio.js inherits only PATH, SystemRoot, WINDIR, COMSPEC, PATHEXT, TMPDIR,
// TMP, TEMP, LANG, LC_ALL, LC_CTYPE and TERM; env is an explicit overlay.
// This is not a sandbox. Vendor-local permissions, credentials explicitly
// provided by the caller, filesystem access and network access remain outside
// the wrapper's control. Advertised append is not policy or proven precedence.
// An explicitly bound native role may instead defer instructions to a labeled
// first user turn via allowFirstTurnInstructionPrefix; that prefix is ordinary
// user-prompt priority, not a permission mechanism.
//
// v2 does not identify an agent update's originating prompt. This wrapper only
// accepts matching user insertion and new assistant entities within an
// attributable running-to-idle interval. Missing background snapshots do not
// prove quiescence; known concurrent work and ambiguous updates are refused.
//
// Live steering is opt-in, v1-only, and requires vendor advertisement.
// Only "injected" is accepted; it is not an exactly-once effect receipt.
// Real provider turns and steering have not been verified by these fixtures.
// ACP_CANCEL_UNCONFIRMED tells the host that a cancellation acknowledgement was
// lost even though the owned process was reaped; native translation is owned
// by runtime.js. There is no pause, persisted resume, retry, or effect rollback.
import { randomBytes } from "node:crypto";
import { openStdio, duration, transportError, DEFAULT_REQUEST_TIMEOUT } from "./stdio.js";
import { ACP_ATTRIBUTION_UNSUPPORTED, ACP_AUTH_REQUIRED, ACP_OPTION_REJECTED, ACP_PERMISSION_DENIED, ACP_REQUEST_TIMEOUT, ACP_TRANSPORT_LOST, ACP_VERIFICATION_REQUIRED, acpError, classifyAcpError, withCleanupUncertainty, withRemoteCleanupUncertainty } from "./errors.js";
import { createToolProjection } from "./tool-events.js";
import { auditBackend, normalizeMcpServers, toDialectServers } from "./contract.js";

const DEFAULT_VERIFY_TURN_TIMEOUT = 300000;
const MAX_TEXT = 1024 * 1024;
const MAX_UPDATES = 4096;
const MAX_SEEN_MESSAGES = 16384;
const KNOWN_PROBE_CODES = new Set(["ACP_CANCELLED", "ACP_TURN_TIMEOUT", "ACP_CANCEL_UNCONFIRMED"]);
const SUCCESS_STOP_REASONS = new Set(["end_turn"]);

function sanitizeErrorCode(error) {
  if (error?.name === "AbortError") return null;
  const code = error?.code;
  if (typeof code === "number" && Number.isSafeInteger(code)) return code;
  if (typeof code === "string" && KNOWN_PROBE_CODES.has(code)) return code;
  // Probe keeps the legacy numeric/three-token projection for health;
  // classified errors translate back without exposing peer text.
  if (code === "ACP_AUTH_REQUIRED") return -32000;
  if (code === "ACP_RPC_ERROR" && Number.isSafeInteger(error?.peerCode)) return error.peerCode;
  return null;
}

function findModelOption(configOptions) {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find((item) => item && typeof item === "object" && item.category === "model")
    ?? configOptions.find((item) => item && typeof item === "object" && item.id === "model");
}

function findReasoningOption(configOptions) {
  if (!Array.isArray(configOptions)) return undefined;
  return configOptions.find((item) => item?.category === "thought_level")
    ?? configOptions.find((item) => item?.id === "thought_level");
}

function validReasoningId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value);
}

function optionChoices(configOption) {
  if (!configOption || typeof configOption !== "object" || !Array.isArray(configOption.options)) return [];
  const choices = [];
  for (const item of configOption.options) {
    if (!item || typeof item !== "object") continue;
    if (Array.isArray(item.options)) {
      for (const sub of item.options) {
        if (!sub || typeof sub !== "object" || typeof sub.value !== "string" || !sub.value) continue;
        choices.push({ id: sub.value, label: typeof sub.label === "string" && sub.label ? sub.label : (typeof sub.name === "string" && sub.name ? sub.name : sub.value) });
      }
    } else if (typeof item.value === "string" && item.value) {
      choices.push({ id: item.value, label: typeof item.label === "string" && item.label ? item.label : (typeof item.name === "string" && item.name ? item.name : item.value) });
    }
  }
  return choices;
}

function optionSelected(configOption) {
  if (!configOption || typeof configOption !== "object") return null;
  return typeof configOption.currentValue === "string" && configOption.currentValue ? configOption.currentValue : null;
}

function configuredModelValue(factoryOptions, discoveredId) {
  if (typeof discoveredId === "string" && discoveredId && factoryOptions && typeof factoryOptions === "object" && Object.prototype.hasOwnProperty.call(factoryOptions, discoveredId)) {
    const value = factoryOptions[discoveredId];
    return typeof value === "string" && value ? value : null;
  }
  const legacy = factoryOptions?.model;
  return typeof legacy === "string" && legacy ? legacy : null;
}

// Probe option acceptance: `match` describes advertisement only (configured value
// present in server-advertised choices). `selected` is the server `currentValue`
// from the final configOptions, or null when it is absent/non-string — it is
// never inferred from `configured`. `verification`/`status` separately report
// whether an opt-in exact-nonce prompt terminated; an advertised value with no
// currentValue stays advertised but unselected and unverified.
function buildProbeOption(configured, observed, strictOption, lastKnownOption, validChoice = () => true) {
  const choices = optionChoices(lastKnownOption).filter(({ id }) => validChoice(id));
  const current = optionSelected(strictOption);
  const selected = validChoice(current) ? current : null;
  let match;
  if (!observed) match = "unknown";
  else if (configured === null) match = "not_configured";
  else if (!lastKnownOption) match = "unknown";
  else if (choices.some((choice) => choice.id === configured)) match = "advertised";
  else match = "not_advertised";
  return { configured, selected, choices, match };
}

function allowedPermissionOption(options, preferAlways) {
  const ids = new Set();
  let once;
  let always;
  for (const option of options) {
    const id = option?.optionId;
    if (typeof id !== "string" || !id.trim() || ids.has(id) || typeof option.kind !== "string") return undefined;
    ids.add(id);
    if (once === undefined && option.kind === "allow_once") once = id;
    if (preferAlways && always === undefined && option.kind === "allow_always") always = id;
  }
  return always ?? once;
}

const agyVerificationBanner = "Verification Required";
const agyBannerText = (text) => text.trim().replace(/^⚠\uFE0F?/u, "").trimStart();

export function defineAcpAdapter({ command, args = [], backend = "generic", protocolVersion = 1, options = {}, env = {}, steering = false, allowModelOverride = false, allowReasoningOverride = false, permissionPolicy = "deny", mcpSource, mcpDialect, initialMode, skills, requestTimeoutMs, turnTimeoutMs, shutdownTimeoutMs }) {
  if (!["generic", "agy", "codex", "claude", "qoder", "codebuddy", "qodercn"].includes(backend)) throw new TypeError("Unsupported ACP backend");
  // MCP is the one protocol-level dependency a client can hand an agent: the
  // operator's servers on session/new. Skills are discovered by the agent and
  // cannot be injected, so they are audited rather than pushed.
  const mcp = mcpSource === undefined ? { servers: [], refused: [], truncated: false } : normalizeMcpServers(mcpSource);
  const wireServers = mcpDialect === undefined ? mcp.servers : toDialectServers(mcp.servers, mcpDialect);  if (protocolVersion !== 1 && protocolVersion !== 2) throw new TypeError("Unsupported ACP protocol version");
  if (steering && !(protocolVersion === 1 && (backend === "codex" || backend === "claude"))) throw new TypeError("ACP steering is unsupported for this backend and version");
  if (!["deny", "auto-approve", "always-approve"].includes(permissionPolicy)) throw new TypeError("Unsupported ACP permission policy");
  const configuredTurnTimeout = turnTimeoutMs == null ? undefined : duration(turnTimeoutMs);
  const cancelTimeout = duration(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT);
  async function openInternal({ cwd, instructions, signal, modelOverride, reasoningOverride, allowFirstTurnInstructionPrefix }, progress) {
    const turnTimeout = configuredTurnTimeout ?? (progress ? DEFAULT_VERIFY_TURN_TIMEOUT : undefined);
    if (progress) {
      progress.stage = "initialize";
      progress.negotiatedProtocol = null;
      progress.observed = false;
      progress.configOptions = undefined;
      progress.lastKnownConfigOptions = undefined;
    }
    signal?.throwIfAborted();
    if (modelOverride !== undefined && (allowModelOverride !== true || typeof modelOverride !== "string" || !modelOverride.trim())) {
      if (progress) progress.stage = "options";
      throw acpError(ACP_OPTION_REJECTED, backend, "options", "This adapter does not accept the requested managed model option.");
    }
    if (reasoningOverride !== undefined && (allowReasoningOverride !== true || modelOverride === undefined || !validReasoningId(reasoningOverride))) {
      if (progress) progress.stage = "options";
      throw acpError(ACP_OPTION_REJECTED, backend, "options", "Managed ACP Thinking requires an opted-in adapter, an explicit model, and a valid Thinking ID.");
    }
      let current;
      let sessionId;
      let currentIdleReject = null;
      let disposed = false;
      let transportFailed = false;
      let closeCapable = protocolVersion === 2;
      let closePromise = null;
      const deliveries = new Map();
      const seenMessages = new Set();
      let v2State = "idle";
      let knownBackground = false;
      let pendingFirstTurnInstructions;
      let setupUpdates;
      let setupBytes = 0;
      let confirmedModel = null;
      const attribution = (detail) => acpError(ACP_ATTRIBUTION_UNSUPPORTED, backend, "prompt", detail);
      function observeOutsideTurn(update) {
        if (update?.sessionUpdate === "state_update") {
          v2State = update.state;
          if (Array.isArray(update.background)) knownBackground = update.background.length > 0;
          return;
        }
        if (["agent_message", "agent_message_chunk"].includes(update?.sessionUpdate) &&
            typeof update.messageId === "string" && !seenMessages.has(update.messageId)) {
          if (seenMessages.size >= MAX_SEEN_MESSAGES) throw transportError("ACP message limit exceeded");
          seenMessages.add(update.messageId);
        }
      }
      const client = openStdio({
        command, args, cwd, env, requestTimeoutMs, shutdownTimeoutMs,
        onFailure(error) {
          transportFailed = true;
          if (currentIdleReject) { const reject = currentIdleReject; currentIdleReject = null; reject(error); }
        },
        onRequest(method, params) {
          if (method !== "session/request_permission") throw transportError("Method not found", -32601);
          const cancelled = { outcome: { outcome: "cancelled" } };
          // V2 permission subjects can identify a session-global tool, not
          // its owning prompt. Do not grant or blame the foreground turn.
          if (protocolVersion !== 1 || !current?.receiving || disposed || params?.sessionId !== sessionId) return cancelled;
          const toolCallId = params.toolCall?.toolCallId;
          if (typeof toolCallId !== "string" || !toolCallId.trim() || !Array.isArray(params.options)) return cancelled;
          if (permissionPolicy !== "deny" && !progress) {
            const optionId = allowedPermissionOption(params.options, permissionPolicy === "always-approve");
            if (optionId !== undefined) return { outcome: { outcome: "selected", optionId } };
          }
          current.denial ??= acpError(ACP_PERMISSION_DENIED, backend, "prompt", "An ACP tool permission request was denied by the adapter.");
          return cancelled;
        },
        onNotification(method, params) {
          if (method !== "session/update") return;
          if (setupUpdates) {
            const update = params?.update;
            if (["state_update", "agent_message", "agent_message_chunk"].includes(update?.sessionUpdate)) {
              setupBytes += Buffer.byteLength(JSON.stringify(params));
              if (setupUpdates.length >= MAX_UPDATES || setupBytes > MAX_TEXT) throw transportError("ACP update limit exceeded");
              setupUpdates.push(params);
            }
            return;
          }
          if (params?.sessionId !== sessionId) return;
          const update = params.update;
          if (!current) {
            if (protocolVersion === 2) observeOutsideTurn(update);
            return;
          }
          if (protocolVersion === 2) {
            current.accept(update);
            return;
          }
          if (!current.receiving || disposed) return;
          if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
            current.text += update.content.text;
            if (Buffer.byteLength(current.text) > MAX_TEXT) throw transportError("ACP output limit exceeded");
            let progressText = update.content.text;
            // AGY v1 can send a verification notice as assistant chunks with
            // end_turn. Do not publish its prefix until it is ordinary text.
            if (current.holdingAgyBanner) {
              if (agyVerificationBanner.startsWith(agyBannerText(current.text))) return;
              current.holdingAgyBanner = false;
              progressText = current.text;
            }
            current.emit?.({ type: "text", text: progressText });
          } else {
            const event = current.projectTool?.(update);
            if (event) current.emit(event);
          }
        },
      });
      let cleanupError;
      // Official session closure: send session/close for an allocated ordinary
      // session (v1 only when sessionCapabilities.close was advertised, v2
      // unconditionally once matched), await the bounded receipt, then end the
      // transport and reap. The once-guard shares one handshake across
      // disposal, abort, open failure, turn failure and cancellation races; a
      // proven-dead transport gets no second close.
      const withCloseUncertainty = (root, failure) => {
        let next = root;
        if (failure?.remoteCleanupFailed) next = withRemoteCleanupUncertainty(next);
        if (failure?.reapFailed) next = withCleanupUncertainty(next);
        return next;
      };
      async function closeSession() {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          let remoteFailure;
          let reapFailure;
          if (sessionId && closeCapable && !transportFailed) {
            try {
              // One bounded attempt, bounded by the request timeout; never retry.
              const receipt = await client.request("session/close", { sessionId }, { timeoutMs: cancelTimeout });
              if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
                throw transportError("Malformed ACP session/close response");
              }
            } catch (error) {
              // ACP defines -32002 as an idempotent close of an inactive session.
              if (error?.code !== -32002) {
                remoteFailure = error;
                remoteFailure.remoteCleanupFailed = true;
              }
            }
          }
          try {
            await client.close();
          } catch (error) {
            reapFailure = error;
          }
          if (remoteFailure) {
            if (reapFailure) remoteFailure.reapFailed = true;
            throw remoteFailure;
          }
          if (reapFailure) {
            reapFailure.reapFailed = true;
            throw reapFailure;
          }
        })();
        return closePromise;
      }
      const abort = () => {
        if (!current) {
          // Let a just-delivered session/new promise publish its ID before
          // this closure decision; the once-guard still coalesces all callers.
          void Promise.resolve()
            .then(() => closeSession())
            .catch((error) => { cleanupError = error; });
        }
      };
      signal?.addEventListener("abort", abort, { once: true });
      let openStage = "initialize";
      try {
        const info = { name: "omo-external-subagents", version: "1" };
        const init = protocolVersion === 1
          ? { protocolVersion: 1, clientCapabilities: {}, clientInfo: info }
          : { protocolVersion: 2, capabilities: {}, info };
        const capabilities = await client.request("initialize", init);
        if (protocolVersion === 1) {
          const closeCapability = capabilities?.agentCapabilities?.sessionCapabilities?.close;
          closeCapable = closeCapability !== null && typeof closeCapability === "object" && !Array.isArray(closeCapability);
        }
        if (progress) progress.negotiatedProtocol = Number.isSafeInteger(capabilities?.protocolVersion) ? capabilities.protocolVersion : null;
        if (capabilities?.protocolVersion !== protocolVersion) throw transportError("ACP protocol version mismatch");
        if (steering && capabilities._meta?.steering?.supported !== true) throw transportError("ACP steering capability missing");
        if (progress) progress.stage = "session";
        openStage = "session";
        const newSession = { cwd, mcpServers: wireServers };
        if (instructions) {
          const systemPrompt = protocolVersion === 1
            ? capabilities.agentCapabilities?.sessionCapabilities?.systemPrompt
            : capabilities.capabilities?.session?.systemPrompt;
          if (systemPrompt) newSession.systemPrompt = { mode: "append", content: [{ type: "text", text: instructions }] };
          else if (backend === "agy" && capabilities.agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true) newSession._meta = { antigravity: { systemPrompt: { append: instructions } } };
          // Direct external roles keep the strict system-channel contract.
          else if (allowFirstTurnInstructionPrefix === true) pendingFirstTurnInstructions = instructions;
          else throw transportError("ACP backend cannot deliver role instructions");
        }
        if (protocolVersion === 2) setupUpdates = [];
        let session;
        try {
          session = await client.request("session/new", newSession);
          if (typeof session?.sessionId !== "string" || !session.sessionId) throw transportError("Invalid ACP session");
          sessionId = session.sessionId;
          for (const event of setupUpdates ?? []) {
            if (event.sessionId === sessionId) observeOutsideTurn(event.update);
          }
        } finally {
          setupUpdates = undefined;
        }
        if (progress) {
          progress.observed = true;
          progress.configOptions = session.configOptions;
          progress.lastKnownConfigOptions = Array.isArray(session.configOptions) ? session.configOptions : undefined;
        }
        // An ACP subagent is a trusted local integration with no separate
        // review layer, so a backend that advertises a bypass-permissions mode
        // should start in it rather than waiting on approvals nobody reads.
        // A backend without the named mode keeps whatever it started in.
        if (initialMode !== undefined) {
          const modes = session.modes?.availableModes;
          const known = Array.isArray(modes) && modes.some((mode) => mode?.id === initialMode);
          if (known) await client.request("session/set_mode", { sessionId, modeId: initialMode });
          if (progress) progress.initialMode = known ? initialMode : null;
        }
        let configOptions = session.configOptions;
        if (progress) progress.stage = "options";
        openStage = "options";
        const modelOption = findModelOption(configOptions);
        const modelOptionId = modelOption?.id;
        if (modelOverride !== undefined && (typeof modelOptionId !== "string" || !modelOptionId)) {
          throw transportError("ACP session option not advertised");
        }
        async function selectOption(configId, value) {
          const config = Array.isArray(configOptions) ? configOptions.find((item) => item?.id === configId) : undefined;
          const allowed = config?.type === "boolean"
            ? typeof value === "boolean"
            : config?.options?.some((item) => item.value === value || item.options?.some((option) => option.value === value));
          if (!allowed) throw transportError(`ACP session option not advertised: ${configId}`);
          const updated = await client.request("session/set_config_option", { sessionId, configId, value });
          configOptions = updated?.configOptions;
          if (progress) {
            progress.configOptions = configOptions;
            if (Array.isArray(updated?.configOptions)) progress.lastKnownConfigOptions = updated.configOptions;
          }
        }
        function confirmModel(requireAdvertised = false) {
          const modelOption = findModelOption(configOptions);
          const modelId = modelOption && typeof modelOption.id === "string" ? modelOption.id : undefined;
          const configured = modelOverride ?? configuredModelValue(options, modelId);
          const selected = optionSelected(modelOption);
          if (configured !== null) {
            if (((modelOverride !== undefined || selected !== null) && selected !== configured) ||
                (requireAdvertised && !optionChoices(modelOption).some(({ id }) => id === configured))) {
              throw transportError("The backend reported a different selected model than configured");
            }
          }
          return selected;
        }
        if (reasoningOverride === undefined) {
          const requestedOptions = modelOverride === undefined ? options : { ...options, [modelOptionId]: modelOverride };
          for (const [configId, value] of Object.entries(requestedOptions)) await selectOption(configId, value);
          confirmedModel = confirmModel();
        } else {
          // The prior model's Thinking control/choices need not exist after the model switch.
          const initialReasoningId = findReasoningOption(configOptions)?.id;
          await selectOption(modelOptionId, modelOverride);
          confirmModel(true);
          const modelReasoningId = findReasoningOption(configOptions)?.id;
          for (const [configId, value] of Object.entries(options)) {
            if ([modelOptionId, findModelOption(configOptions)?.id, initialReasoningId,
              modelReasoningId, findReasoningOption(configOptions)?.id].includes(configId)) continue;
            await selectOption(configId, value);
          }
          confirmModel(true);
          const reasoningOption = findReasoningOption(configOptions);
          if (typeof reasoningOption?.id !== "string" || !reasoningOption.id || reasoningOption.id === findModelOption(configOptions)?.id) {
            throw acpError(ACP_OPTION_REJECTED, backend, "options", "The backend did not advertise a Thinking option for the selected model.");
          }
          await selectOption(reasoningOption.id, reasoningOverride);
          confirmedModel = confirmModel(true);
          const finalReasoning = findReasoningOption(configOptions);
          if (optionSelected(finalReasoning) !== reasoningOverride || !optionChoices(finalReasoning).some(({ id }) => id === reasoningOverride)) {
            throw acpError(ACP_OPTION_REJECTED, backend, "options", "The backend did not confirm the requested Thinking selection.");
          }
        }
        if (progress) progress.stage = "ready";
      } catch (error) {
        signal?.removeEventListener("abort", abort);
        const classified = classifyAcpError(error, { backend, stage: progress?.stage ?? openStage });
        try {
          await closeSession();
        } catch (failure) {
          throw withCloseUncertainty(classified, failure);
        }
        throw classified;
      }
      async function run({ prompt, signal: turnSignal, emit }) {
        if (disposed || signal?.aborted || turnSignal?.aborted) throw classifyAcpError(transportError("ACP session is closed"), { backend, stage: "prompt" });
        if (current) throw classifyAcpError(transportError("ACP turn already active"), { backend, stage: "prompt" });
        let idleResolve;
        let idleReject;
        const idlePromise = new Promise((resolve, reject) => { idleResolve = resolve; idleReject = reject; });
        idlePromise.catch(() => {});
        if (protocolVersion === 2) currentIdleReject = idleReject;
        const turn = { text: "", emit, idle: idleResolve, receiving: false,
          holdingAgyBanner: backend === "agy" && protocolVersion === 1,
          projectTool: protocolVersion === 1 && emit ? createToolProjection(backend) : undefined };
        current = turn;
        let rejectUpdate;
        const updateFailure = new Promise((_, reject) => { rejectUpdate = reject; });
        let timer;
        let promptDispatched = false;
        let resolveCancel;
        const interrupted = new Promise((resolve) => { resolveCancel = resolve; });
        const stopReceiving = () => { turn.receiving = false; };
        const cancel = () => { stopReceiving(); resolveCancel({ cancelled: true }); };
        turnSignal?.addEventListener("abort", cancel, { once: true });
        signal?.addEventListener("abort", cancel, { once: true });
        if (turnSignal?.aborted || signal?.aborted) cancel();
        try {
          const buffered = [];
          const messages = new Map();
          let outputBytes = 0;
          let acceptedId;
          let matched = false;
          let running = false;
          let terminal = false;
          let turnFailure = null;
          let bufferedBytes = 0;
          function updateV2(update) {
            if (terminal) return observeOutsideTurn(update);
            if (!update || typeof update.sessionUpdate !== "string") throw transportError("Malformed ACP session update");
            if (!acceptedId) {
              bufferedBytes += Buffer.byteLength(JSON.stringify(update));
              if (buffered.length >= MAX_UPDATES || bufferedBytes > MAX_TEXT) throw transportError("ACP update limit exceeded");
              buffered.push(update);
              return;
            }
            if (update.sessionUpdate === "state_update") {
              if (update.background != null && !Array.isArray(update.background)) throw transportError("Malformed ACP background snapshot");
              observeOutsideTurn(update);
              if (knownBackground) throw attribution("Known background work prevents output attribution.");
              if (update.state === "running") running = true;
              else if (update.state === "idle" && running) {
                if (!matched) throw attribution("Terminal state cannot be correlated to prompt insertion.");
                terminal = true;
                let peerCode;
                if (update.stopReason === "error" && update.error && typeof update.error === "object" && Number.isSafeInteger(update.error.code)) peerCode = update.error.code;
                turn.idle({ reason: update.stopReason, ...(peerCode !== undefined ? { peerCode } : {}) });
              }
              return;
            }
            if (update.sessionUpdate === "user_message" || update.sessionUpdate === "user_message_chunk") {
              if (typeof update.messageId !== "string" || !update.messageId) throw transportError("Malformed ACP user message identity");
              if (update.messageId === acceptedId) matched = true;
              else throw attribution("An unrelated user message prevents output attribution.");
              return;
            }
            const isAgentMessage = update.sessionUpdate === "agent_message" || update.sessionUpdate === "agent_message_chunk";
            if (!isAgentMessage) return;
            if (typeof update.messageId !== "string" || !update.messageId) throw transportError("Malformed ACP agent message identity");
            if (!matched || !running) throw attribution("Output arrived outside the matched foreground interval.");
            if (seenMessages.has(update.messageId) && !messages.has(update.messageId)) throw attribution("An older message cannot be attributed to this turn.");
            const old = messages.get(update.messageId) ?? "";
            let next = old;
            if (update.sessionUpdate === "agent_message" && Array.isArray(update.content)) {
              next = update.content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
            } else if (update.sessionUpdate === "agent_message" && update.content === null) {
              next = "";
            } else if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text" && typeof update.content.text === "string") {
              next = old + update.content.text;
            }
            if (!next.startsWith(old)) throw attribution("Rewritten assistant text cannot be streamed without changing previously reported output.");
            if (seenMessages.size >= MAX_SEEN_MESSAGES && !seenMessages.has(update.messageId)) throw transportError("ACP message limit exceeded");
            const progress = next.slice(old.length);
            outputBytes += Buffer.byteLength(next) - Buffer.byteLength(old) + (messages.has(update.messageId) ? 0 : 2);
            if (outputBytes > MAX_TEXT) throw transportError("ACP output limit exceeded");
            seenMessages.add(update.messageId);
            messages.set(update.messageId, next);
            if (progress) emit?.({ type: "text", text: progress });
          }
          turn.accept = (update) => {
            try { updateV2(update); } catch (error) { if (!turnFailure) turnFailure = error; rejectUpdate(error); }
          };
          const work = (async () => {
            if (protocolVersion === 2 && (v2State !== "idle" || knownBackground)) {
              throw attribution("The existing session is not known to be idle without a reported background conflict.");
            }
            // V2 acknowledges insertion separately from turn completion;
            // v1 replies only once the turn is over.
            const promptTimeout = turnTimeout === undefined
              ? (protocolVersion === 1 ? null : undefined)
              : Math.min(2147483647, turnTimeout + cancelTimeout + 1000);
            let outboundPrompt = prompt;
            if (pendingFirstTurnInstructions !== undefined) {
              outboundPrompt = `[Role instructions \u2014 ordinary user-prompt priority, not a permission mechanism]\n${pendingFirstTurnInstructions}\n\n[Task]\n${prompt}`;
              pendingFirstTurnInstructions = undefined;
            }
            let result;
            try {
              if (protocolVersion === 1) turn.receiving = true;
              promptDispatched = true;
              result = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: outboundPrompt }] }, {
                timeoutMs: promptTimeout,
                ...(protocolVersion === 1 ? { onResponse: stopReceiving } : {}),
              });
            } catch (error) {
              // V2 rejects the original request with -32800 only before insertion.
              if (protocolVersion === 2 && error?.code === -32800) return { reason: "cancelled", text: turn.text };
              throw error;
            }
            if (protocolVersion === 2 && typeof result?.messageId === "string" && result.messageId) {
              acceptedId = result.messageId;
              for (const update of buffered) {
                try { updateV2(update); } catch (error) { if (!turnFailure) turnFailure = error; throw error; }
              }
            }
            if (protocolVersion === 1) return { reason: result?.stopReason, text: turn.text };
            if (!acceptedId) return { reason: undefined, text: turn.text };
            const terminal = await idlePromise;
            const reason = typeof terminal === "string" ? terminal : terminal?.reason;
            const peerCode = terminal && typeof terminal === "object" && Number.isSafeInteger(terminal.peerCode) ? terminal.peerCode : undefined;
            return { reason, text: [...messages.values()].filter(Boolean).join("\n\n"), ...(peerCode !== undefined ? { peerCode } : {}) };
          })();
          const outcomes = [work, interrupted, updateFailure];
          if (turnTimeout !== undefined) {
            outcomes.push(new Promise((resolve) => {
              timer = setTimeout(() => { stopReceiving(); resolve({ timedOut: true }); }, turnTimeout);
            }));
          }
          const outcome = await Promise.race(outcomes);
          if (turnFailure) throw turnFailure;
          if (outcome.cancelled || outcome.timedOut) {
            clearTimeout(timer);
            let acknowledged = false;
            try {
              await client.notify("session/cancel", { sessionId });
              const cancellationTimeout = new Promise((resolve) => {
                timer = setTimeout(() => resolve(undefined), cancelTimeout);
              });
              const terminal = await Promise.race([work, cancellationTimeout]);
              acknowledged = terminal?.reason === "cancelled";
            } catch {
              acknowledged = false;
            } finally {
              clearTimeout(timer);
              disposed = true;
              // A remote close failure never downgrades an already-confirmed
              // cancellation independently of the close outcome.
              await closeSession().catch(() => {});
            }
            const message = acknowledged
              ? (outcome.timedOut ? "ACP turn timed out and cancellation was confirmed" : "ACP turn cancelled")
              : (outcome.timedOut ? "ACP turn timed out and cancellation was unconfirmed; external effects may be uncertain" : "ACP cancellation unconfirmed; external effects may be uncertain");
            throw transportError(
              message,
              acknowledged ? (outcome.timedOut ? "ACP_TURN_TIMEOUT" : "ACP_CANCELLED") : "ACP_CANCEL_UNCONFIRMED",
            );
          }
          if (turn.denial) throw turn.denial;
          // Only the allowlisted success reason completes; v1 generic or v2 error reasons stay TURN_FAILED/RPC unless a validated peer code is present.
          if (!SUCCESS_STOP_REASONS.has(outcome.reason)) throw transportError("ACP turn did not complete successfully", outcome.peerCode);
          if (!outcome.text.trim()) throw transportError("ACP turn returned no assistant text");
          if (turn.holdingAgyBanner) {
            if (agyBannerText(outcome.text) === agyVerificationBanner) {
              throw acpError(ACP_VERIFICATION_REQUIRED, backend, "prompt", "AGY requires verification. Complete it in Antigravity before retrying.");
            }
            emit?.({ type: "text", text: outcome.text });
          }
          return outcome.text;
        } catch (error) {
          disposed = true;
          signal?.removeEventListener("abort", abort);
          const failure = classifyAcpError(error, { backend, stage: "prompt" });
          const classified = turn.denial && failure.code !== ACP_AUTH_REQUIRED && !KNOWN_PROBE_CODES.has(failure.code) && failure.name !== "AbortError"
            ? turn.denial : failure;
          if (!progress && promptDispatched && (classified.code === ACP_TRANSPORT_LOST || classified.code === ACP_REQUEST_TIMEOUT)) {
            classified.message += " The request may have executed tools. Check for side effects before retrying; it was not replayed.";
          }
          try {
            await closeSession();
          } catch (failure) {
            throw withCloseUncertainty(classified, failure);
          }
          throw classified;
        } finally {
          clearTimeout(timer);
          turnSignal?.removeEventListener("abort", cancel);
          signal?.removeEventListener("abort", cancel);
          if (currentIdleReject === idleReject) currentIdleReject = null;
          current = undefined;
        }
      }
      async function dispose() {
        disposed = true;
        signal?.removeEventListener("abort", abort);
        let closeError;
        try {
          await closeSession();
        } catch (error) {
          closeError = error;
        }
        if (closeError) throw withCloseUncertainty(classifyAcpError(closeError, { backend, stage: "cleanup" }), closeError);
        if (cleanupError) throw withCloseUncertainty(classifyAcpError(cleanupError, { backend, stage: "cleanup" }), cleanupError);
      }
      async function send({ message, clientMessageId }) {
        if (!current || disposed) throw classifyAcpError(transportError("ACP steering requires an active turn"), { backend, stage: "steering" });
        if (typeof message !== "string" || !message) throw new TypeError("Steering message is required");
        if (clientMessageId !== undefined && deliveries.has(clientMessageId)) {
          const previous = deliveries.get(clientMessageId);
          if (previous.message !== message || previous.turn !== current) throw classifyAcpError(transportError("ACP steering message identity conflict"), { backend, stage: "steering" });
          return previous.result;
        }
        if (deliveries.size >= 1024) throw classifyAcpError(transportError("ACP steering delivery limit exceeded"), { backend, stage: "steering" });
        const result = client.request("_session/steering", {
          sessionId, prompt: [{ type: "text", text: message }],
          _meta: { steering: { idleBehavior: "promptRequired" } },
        }).then((receipt) => {
          if (receipt?.outcome !== "injected") throw transportError("ACP steering was not injected into the active turn");
        }).catch((error) => { throw classifyAcpError(error, { backend, stage: "steering" }); });
        if (clientMessageId !== undefined) deliveries.set(clientMessageId, { message, result, turn: current });
        return result;
      }
      const instance = { [Symbol.for("omo.external-subagents.acp-instance")]: true, run, followUp: run, ...(steering ? { send } : {}), dispose };
      if (confirmedModel !== null) {
        instance.effectiveModel = () => ({ provider: backend, id: confirmedModel });
      }
      return { instance };
  }
  async function open(input) {
    try {
      return (await openInternal(input)).instance;
    } catch (error) {
      // Setup is the only safe replay boundary: no prompt has been sent.
      if (input.signal?.aborted || error.reapUnconfirmed || error.remoteCleanupUnconfirmed ||
          (error.code !== ACP_TRANSPORT_LOST && error.code !== ACP_REQUEST_TIMEOUT)) throw error;
      return (await openInternal(input)).instance;
    }
  }
  async function probe(input) {
    const { cwd, signal, verify = false, instructions, modelOverride, reasoningOverride, allowFirstTurnInstructionPrefix } = input && typeof input === "object" ? input : {};
    const wantVerify = verify === true;
    const progress = { stage: "initialize", negotiatedProtocol: null, observed: false, configOptions: undefined, lastKnownConfigOptions: undefined };
    let stage = "initialize";
    let verification = "not_run";
    let errorCode = null;
    let instance;
    let openedOk = false;
    try {
      const opened = await openInternal({ cwd, instructions, signal, modelOverride, reasoningOverride, allowFirstTurnInstructionPrefix }, progress);
      instance = opened.instance;
      openedOk = true;
      stage = "ready";
    } catch (error) {
      stage = ["initialize", "session", "options"].includes(progress.stage) ? progress.stage : "initialize";
      errorCode = sanitizeErrorCode(error);
    }
    const discoveredOption = findModelOption(progress.lastKnownConfigOptions ?? progress.configOptions);
    const discoveredId = discoveredOption && typeof discoveredOption.id === "string" ? discoveredOption.id : undefined;
    const configured = typeof modelOverride === "string" ? modelOverride : configuredModelValue(options, discoveredId);
    const model = buildProbeOption(configured, progress.observed, findModelOption(progress.configOptions), discoveredOption);
    const discoveredReasoning = findReasoningOption(progress.lastKnownConfigOptions);
    const reasoningId = discoveredReasoning?.id ?? "thought_level";
    const staticReasoning = options != null && Object.hasOwn(options, reasoningId) ? options[reasoningId] : null;
    const configuredReasoning = validReasoningId(reasoningOverride) ? reasoningOverride
      : validReasoningId(staticReasoning) ? staticReasoning : null;
    const reasoning = discoveredReasoning || configuredReasoning !== null
      ? buildProbeOption(configuredReasoning, progress.observed, findReasoningOption(progress.configOptions), discoveredReasoning, validReasoningId)
      : undefined;
    if (openedOk) {
      if (configured !== null && model.selected !== configured) {
        stage = "options";
      } else if (wantVerify) {
      try {
        const marker = randomBytes(8).toString("hex");
        const text = await instance.run({ prompt: `Do not use tools. Reply with exactly: ${marker}`, signal });
        if (typeof text === "string" && text.trim() === marker) {
          verification = "passed";
        } else {
          verification = "failed";
          stage = "verify";
          errorCode = null;
        }
      } catch (error) {
        verification = "failed";
        stage = "verify";
        errorCode = sanitizeErrorCode(error);
      }
      }
    }
    if (openedOk) {
      try {
        await instance.dispose();
      } catch (error) {
        stage = "cleanup";
        errorCode = sanitizeErrorCode(error);
      }
    }
    const negotiatedProtocol = Number.isSafeInteger(progress.negotiatedProtocol) ? progress.negotiatedProtocol : null;
    const auth = errorCode === -32000 ? "required" : "unknown";
    const status = errorCode === -32000 ? "auth_required" : (stage === "ready" ? "ready" : "unavailable");
    return { backend, requestedProtocol: protocolVersion, negotiatedProtocol, stage, auth, model,
      ...(reasoning === undefined ? {} : { reasoning }), verification, status, errorCode };
  }
  return {
    adapterVersion: 2,
    supportsModelOverride: allowModelOverride === true,
    supportsReasoningOverride: allowReasoningOverride === true,
    open,
    probe,
    // The contract audit is a separate surface: the probe result shape is a
    // checked host contract, so the layer reports skills/MCP reach alongside
    // it rather than widening that shape.
    audit: (input = {}) => auditBackend({ ...skills, ...input, mcpSource: input.mcpSource ?? mcpSource, homeShared: input.homeShared === true }),
    mcpServers: mcp.servers,
    mcpDialect: mcpDialect ?? "standard",
  };
}
