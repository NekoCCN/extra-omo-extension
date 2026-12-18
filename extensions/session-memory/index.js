import { CommandError, machineCommand, requireFields } from "../shared/command.js";

const name = "session-memory";
const key = Symbol.for("extra-omo-extension.session-memory.v1");

async function request(manager, input = {}, transport) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new CommandError("invalid_arguments", "Expected a JSON object.");
  }
  requireFields(input, ["action"]);
  const { action = "status" } = input;
  if (!["status", "off", "on"].includes(action)) {
    throw new CommandError("invalid_arguments", "Usage: /session-memory off|on|status");
  }
  if (manager?.getHeader?.()?.spawnedBy) {
    throw new CommandError("unsupported", "Session memory control is available in the main session.");
  }
  const control = globalThis[key]?.get(manager);
  if (!control) throw new CommandError("unavailable", "Native session memory adapter unavailable");
  if (action !== "status" && transport?.admit) return transport.admit(() => control(action));
  return control(action);
}

export default function sessionMemory(pi) {
  if (pi.sessionKind === "worker" || pi.sessionContext?.task_id) return;
  let manager;
  pi.on("session_start", (_, ctx) => { manager = ctx.sessionManager; });
  pi.on("session_shutdown", () => { manager = undefined; });
  pi.rpc?.handle?.(name, (input, transport) => request(manager, input, transport));
  pi.registerCommand(name, {
    description: "Pause, resume or check native memory for this session (off|on|status)",
    async handler(args = "", ctx) {
      const run = input => request(ctx.sessionManager, input);
      const machine = machineCommand(args, ctx, name, run);
      if (machine !== undefined) return machine;
      try {
        const { paused } = await run({ action: args.trim() || "status" });
        ctx.ui.notify(`Session memory: ${paused ? "off" : "on"}`, "info");
      } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        ctx.ui.notify(error.message, "error");
      }
    },
  });
}
