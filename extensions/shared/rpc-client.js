import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { CommandError, commandPrefix } from "./command.js";

function send(child, id, type, fields = {}) {
  child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
}

function readReceipt(event, command) {
  if (event.type !== "extension_ui_request") return;
  if (event.method !== "notify") {
    if (["confirm", "select", "input", "editor"].includes(event.method)) {
      throw new CommandError("unexpected_interaction", "The RPC host requested interactive input.");
    }
    return;
  }
  if (typeof event.message !== "string" || !event.message.startsWith(commandPrefix)) return;
  const receipt = JSON.parse(event.message.slice(commandPrefix.length));
  if (receipt?.version !== 1 || receipt.command !== command ||
      (receipt.ok === true ? !Object.hasOwn(receipt, "result") :
        receipt.ok !== false || typeof receipt.error?.code !== "string" || typeof receipt.error?.message !== "string")) {
    throw new CommandError("invalid_receipt", "The extension returned an invalid command receipt.");
  }
  return receipt;
}

export async function runExtensionCommand({ executable, cwd, extension, command, input, session, timeout }) {
  const args = ["--mode", "rpc", "--no-approve", "--no-extensions", "--no-skills",
    "--no-context-files", "--no-prompt-templates", "--extension", extension,
    ...(session ? ["--session", session] : ["--no-session"])];
  const isScript = /\.(?:js|mjs|cjs)$/i.test(executable);
  const child = spawn(isScript ? process.execPath : executable, isScript ? [executable, ...args] : args, {
    cwd, env: { ...process.env, DO_NOT_TRACK: "1", OMO_EXT_OMO: executable },
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  let spawnError;
  child.on("error", (error) => { spawnError = error; });
  child.stdin.on("error", (error) => { if (error.code !== "EPIPE") spawnError ??= error; });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, timeout);
  let receipt;
  let accepted = false;
  let bytes = 0;
  try {
    send(child, "discover", "get_commands");
    for await (const line of lines) {
      bytes += Buffer.byteLength(line);
      if (bytes > 8 * 1024 * 1024) throw new CommandError("output_limit", "The RPC output exceeded 8 MiB.");
      if (!line.startsWith("{")) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new CommandError("invalid_rpc", "The OMO host emitted malformed JSON.");
      }
      if (["agent_start", "turn_start"].includes(event.type)) {
        throw new CommandError("unexpected_model_turn", "The OMO host attempted to start a model turn.");
      }
      const reply = readReceipt(event, command);
      if (reply) {
        if (!accepted || receipt) throw new CommandError("invalid_receipt", "Received an unsolicited or duplicate command receipt.");
        receipt = reply;
      }
      if (event.type !== "response") continue;
      if (event.id === "discover" && !accepted) {
        if (!event.success || !event.data?.commands?.some(({ name }) => name === command)) {
          throw new CommandError("command_unavailable", `The native host did not discover /${command}.`);
        }
        accepted = true;
        send(child, "command", "prompt", { message: `/${command} --json ${JSON.stringify(input)}` });
      } else if (event.id === "command" && accepted) {
        if (!event.success) throw new CommandError("rpc_failed", "The OMO host rejected the command request.");
        if (!receipt) throw new CommandError("missing_receipt", "RPC succeeded without an extension command receipt.");
        return receipt;
      }
    }
    if (timedOut) throw new CommandError("timeout", "The extension command timed out.");
    if (spawnError) throw new CommandError("host_unavailable", "Could not start the OMO executable.");
    throw new CommandError("host_exited", "The OMO host exited before returning a command result.");
  } finally {
    clearTimeout(deadline);
    lines.close();
    child.stdin.end();
    const reap = setTimeout(() => child.kill("SIGKILL"), 2000);
    try {
      await closed;
    } finally {
      clearTimeout(reap);
    }
  }
}
