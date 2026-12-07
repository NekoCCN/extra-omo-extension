import { pathToFileURL } from "node:url";
import { toolProgress } from "./external-subagents-tool-progress.js";
import { openTranscript } from "./external-subagents-transcript.js";

// Only the local defineAcpAdapter instance carries this, never a wire update.
const acpInstance = Symbol.for("omo.external-subagents.acp-instance");

// Bounded ACP model-confirmed shape. Only a positively reported
// optionSelected(findModelOption(configOptions)) string with a provider
// from the adapter backend is ever surfaced; anything else stays unknown.
function confirmedFrom(instance) {
  if (!instance || typeof instance.effectiveModel !== "function") return undefined;
  let model;
  try {
    model = instance.effectiveModel();
  } catch {
    return undefined;
  }
  if (!model || typeof model !== "object") return undefined;
  const provider = model.provider;
  const id = model.id;
  if (typeof provider !== "string" || typeof id !== "string") return undefined;
  if (!provider || !id) return undefined;
  if (provider.length > 200 || id.length > 500) return undefined;
  if (provider.trim() !== provider || id.trim() !== id) return undefined;
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(provider) || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(id)) return undefined;
  return { provider, id };
}

export function childFor(spec, { modulePath, modelOverride, bound = false, reasoningOverride, requireWireModel = false, openJournal }) {
  const controller = new AbortController();
  const listeners = new Set();
  const sends = new Set();
  let outcome;
  let text;
  let begun = false;
  let active = false;
  let instance;
  let transcript;
  let acpFailed = false;
  let disposed = false;
  let cleanup;
  let cleanupConfirmed = false;
  const cancellationNotes = new Set();
  function recordCancellation(error) {
    if (error?.code === "ACP_CANCEL_UNCONFIRMED") {
      cancellationNotes.add("ACP cancellation was not confirmed by the agent; external effects may still have occurred.");
    }
    if (error?.remoteCleanupUnconfirmed === true) {
      cancellationNotes.add("ACP session close was not confirmed by the agent.");
    }
    if (error?.reapUnconfirmed === true) {
      cancellationNotes.add("ACP local process reaping could not be confirmed.");
    }
  }
  const notify = (event) => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        try {
          console.error("External subagent event listener failed:", error);
        } catch (reportError) {
          process.emitWarning(`External subagent event listener failed: ${String(error)}; diagnostic handler failed: ${String(reportError)}`);
        }
      }
    }
  };
  function turn(prompt, run) {
    active = true;
    let current = true;
    let visible = transcript?.turn(prompt);
    const progress = toolProgress((event) => {
      visible?.tool(event);
      notify(event);
    });
    const emit = (event) => {
      if (disposed || !current || controller.signal.aborted) return;
      if (event?.type === "text" && typeof event.text === "string" && event.text.length > 0) {
        visible?.chunk(event.text);
        notify({ type: "external_subagent_progress", text: event.text });
      } else if (event?.type === "tool") {
        progress(instance?.[acpInstance] === true ? event : { ...event, resultText: undefined });
      }
    };
    const turnController = new AbortController();
    const abortTurn = () => turnController.abort();
    if (controller.signal.aborted) abortTurn();
    else controller.signal.addEventListener("abort", abortTurn, { once: true });
    const startTranscript = async () => {
      if (!openJournal || instance[acpInstance] !== true || typeof spec.externalTaskPrompt !== "string") return;
      transcript = await openTranscript(() => openJournal(spec), spec.externalTaskPrompt, () => !controller.signal.aborted);
      if (!transcript || controller.signal.aborted) return;
      visible = transcript.turn();
      notify({ type: "external_subagent_transcript_ready" });
    };
    outcome = (async () => {
      try {
        if (controller.signal.aborted) return { status: "cancelled" };
        const result = await run({ prompt, signal: turnController.signal, emit }, startTranscript);
        if (controller.signal.aborted || disposed) return { status: "cancelled" };
        if (typeof result !== "string" || (instance && result.trim().length === 0)) throw new TypeError("External adapter must return a nonempty string");
        text = result;
        visible?.finish(result);
        notify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: result }] } });
        return { status: "completed", finalResponse: result };
      } catch (error) {
        if (controller.signal.aborted || disposed) {
          recordCancellation(error);
          return { status: "cancelled" };
        }
        if (typeof error?.code === "string" && /^ACP_[A-Z_]+$/.test(error.code)) acpFailed = true;
        return { status: "error", failure: { kind: "child-prompt-failed", message: error instanceof Error ? error.message : String(error), cause: error } };
      } finally {
        current = false;
        active = false;
        controller.signal.removeEventListener("abort", abortTurn);
      }
    })();
    return outcome;
  }
  async function deliver(message, mode, options) {
    if (!child.externalCanSend()) throw new Error("External subagent cannot accept live input");
    const sending = Promise.resolve().then(() => {
      if (disposed || !active || controller.signal.aborted) throw new Error("External subagent is no longer running");
      return instance.send({ message, mode, clientMessageId: options?.clientMessageId });
    });
    sends.add(sending);
    try { await sending; } finally { sends.delete(sending); }
  }
  function close() {
    if (!cleanup) {
      disposed = true;
      controller.abort();
      cleanup = (async () => {
        if (outcome) await outcome;
        await Promise.allSettled([...sends]);
        try {
          if (instance?.dispose) await instance.dispose();
        } catch (error) {
          if (controller.signal.aborted) recordCancellation(error);
          throw error;
        } finally {
          transcript?.dispose();
        }
        cleanupConfirmed = true;
      })();
    }
    return cleanup;
  }
  const child = {
    task_id: spec.taskId,
    kind: "in-process",
    externalOneShot: true,
    get sessionId() { return transcript?.sessionId; },
    pid: undefined,
    effectiveModel: () => confirmedFrom(instance),
    // Native teardown proceeds after its deadline even if our cleanup
    // promise is still pending. Do not mistake that for a confirmed stop.
    externalCancellationNote: () => [...cancellationNotes].join(" ") ||
      (disposed && !cleanupConfirmed ? "External task cleanup was not confirmed; external effects may still have occurred." : undefined),
    externalCanSend: () => !disposed && !controller.signal.aborted && active && typeof instance?.send === "function",
    externalCanFollowUp: () => !disposed && !controller.signal.aborted && !active && !acpFailed && typeof instance?.followUp === "function",
    steer: (message, options) => deliver(message, "steer", options),
    followUp: async (prompt, options) => {
      if (active) return deliver(prompt, "followUp", options);
      if (!child.externalCanFollowUp()) throw new Error("External subagent cannot start a follow-up turn");
      turn(prompt, (input) => instance.followUp(input));
    },
    abort: close,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    waitForOutcome: () => {
      if (!outcome) throw new Error("External subagent has not begun");
      return outcome;
    },
    lastAssistantText: () => text,
    dispose: close,
  };
  return {
    child,
    firstPrompt: spec.prompt,
    begin() {
      if (begun) throw new Error("External subagent has already begun");
      begun = true;
      turn(spec.prompt, async ({ prompt, signal, emit }, startTranscript) => {
        const adapter = await import(pathToFileURL(modulePath).href);
        if (controller.signal.aborted) return "";
        if (modelOverride !== undefined && (adapter.adapterVersion !== 2 || adapter.supportsModelOverride !== true)) {
          throw Object.assign(new Error("[ACP_OPTION_REJECTED] backend=generic stage=options: The bound adapter does not support managed ACP model selection."), {
            code: "ACP_OPTION_REJECTED",
          });
        }
        if (reasoningOverride !== undefined && (adapter.adapterVersion !== 2 || adapter.supportsReasoningOverride !== true)) {
          throw Object.assign(new Error("[ACP_OPTION_REJECTED] backend=generic stage=options: The bound adapter does not support managed ACP Thinking selection."), {
            code: "ACP_OPTION_REJECTED",
          });
        }
        // Bound categories carry the real category name (never a fake
        // agent); bound roles carry their native role name.
        const routeName = spec.agentType ?? spec.category;
        if (adapter.adapterVersion === 1 && typeof adapter.run === "function") {
          return adapter.run({ taskId: spec.taskId, role: routeName, prompt, instructions: spec.instructions, cwd: spec.cwd, signal: controller.signal });
        }
        if (adapter.adapterVersion !== 2 || typeof adapter.open !== "function") throw new Error("Invalid external adapter contract");
        instance = await adapter.open({
          taskId: spec.taskId, role: routeName, instructions: spec.instructions, cwd: spec.cwd, signal: controller.signal,
          ...(modelOverride === undefined ? {} : { modelOverride }),
          ...(reasoningOverride === undefined ? {} : { reasoningOverride }),
          // Only an explicitly bound native route (role or category) may
          // fall back to a labeled first-turn instruction prefix; direct
          // roles keep the strict system-channel-only contract.
          ...(bound ? { allowFirstTurnInstructionPrefix: true } : {}),
        });
        if (controller.signal.aborted) return "";
        if (!instance || typeof instance.run !== "function") throw new Error("Invalid external adapter contract");
        if (requireWireModel) {
          const confirmed = confirmedFrom(instance);
          if (instance[acpInstance] !== true && !confirmed) {
            try { await instance.dispose?.(); } catch {}
            instance = undefined;
            throw Object.assign(new Error("[ACP_OPTION_REJECTED] backend=generic stage=options: The bound adapter does not support verified ACP wire model selection."), {
              code: "ACP_OPTION_REJECTED",
            });
          }
          if (!confirmed || confirmed.id !== modelOverride) {
            try { await instance.dispose?.(); } catch {}
            instance = undefined;
            throw Object.assign(new Error("[ACP_MODEL_MISMATCH] backend=generic stage=options: The backend did not confirm the requested ACP model selection."), {
              code: "ACP_MODEL_MISMATCH",
            });
          }
        }
        await startTranscript();
        if (controller.signal.aborted) return "";
        if (!disposed) {
          const confirmed = confirmedFrom(instance);
          if (confirmed) {
            // Native u0 observes message.provider/message.model without
            // requiring message_end or a role; the record stays the
            // external-task/* sentinel and only effective_model is set.
            notify({ type: "external_subagent_model_confirmed", message: { provider: confirmed.provider, model: confirmed.id } });
          }
        }
        return instance.run({ prompt, signal, emit });
      });
      return { turnId: "initial", outcome };
    },
  };
}
