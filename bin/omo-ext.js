#!/usr/bin/env node
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CommandError, commandFailure, parseRequest } from "../extensions/shared/command.js";
import { formatReceipt } from "../extensions/shared/cli-format.js";
import { runExtensionCommand } from "../extensions/shared/rpc-client.js";

const targets = {
  "acp-model": "acpagent/index.js",
  "actions": "sidebar-density/index.js",
  "agent-detail": "agent-detail-style/index.js",
  "auto-compact": "auto-compact/index.js",
  "background": "sidebar-density/index.js",
  "mode": "planning-guide/index.js",
  "prompts": "prompts/index.js",
  "subagent-model": "subagent-model/index.js",
};
const help = `Usage: omo-ext <command> [--data <JSON>] [--cwd <directory>] [--session <inactive file>]

Commands: ${Object.keys(targets).join(", ")}

  --omo <binary>   OMO executable or JavaScript entry point (default: omo)
  --timeout <ms>   RPC deadline, between 1000 and 120000 (default: 30000)
  --json           Emit the versioned machine receipt instead of readable text
  --pretty         Emit indented JSON

Runs one native extension command without starting a model turn.
The default session is ephemeral; never open an active session file here.`;

let command = null;
let indent = 0;
let machine = process.argv.slice(2).some((arg) => arg === "--json" || arg === "--pretty");
function print(receipt) {
  if (machine) console.log(JSON.stringify(receipt, null, indent));
  else (receipt.ok ? console.log : console.error)(formatReceipt(receipt));
}
try {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: { help: { type: "boolean", short: "h" }, data: { type: "string" }, cwd: { type: "string" },
        session: { type: "string" }, omo: { type: "string" }, timeout: { type: "string" },
        json: { type: "boolean" }, pretty: { type: "boolean" } },
    });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new CommandError("invalid_arguments", "Invalid CLI arguments. See omo-ext --help.");
  }
  const { values, positionals } = parsed;
  machine = values.json || values.pretty;
  indent = values.pretty ? 2 : 0;
  if (values.help || (positionals.length === 0 && process.argv.length === 2)) {
    console.log(help);
  } else {
    [command] = positionals;
    if (positionals.length !== 1 || !Object.hasOwn(targets, command)) {
      throw new CommandError("invalid_arguments", "Choose one supported command. See omo-ext --help.");
    }
    const timeout = values.timeout === undefined ? 30_000 : Number(values.timeout);
    if (!Number.isSafeInteger(timeout) || timeout < 1000 || timeout > 120_000) {
      throw new CommandError("invalid_arguments", "--timeout must be between 1000 and 120000 ms.");
    }
    const cwd = resolve(values.cwd ?? ".");
    const session = values.session === undefined ? undefined : resolve(cwd, values.session);
    if (session && !await lstat(session).then((entry) => entry.isFile(), (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    })) throw new CommandError("invalid_arguments", "--session must name an existing regular inactive session file.");
    const executable = values.omo ?? "omo";
    const result = await runExtensionCommand({
      executable: /[\\/]/.test(executable) || /\.(?:js|mjs|cjs)$/i.test(executable) ? resolve(executable) : executable,
      cwd, extension: fileURLToPath(new URL(`../extensions/${targets[command]}`, import.meta.url)),
      command, input: parseRequest(values.data ?? ""), session, timeout,
    });
    print(result);
    if (!result.ok) process.exitCode = 1;
  }
} catch (error) {
  const result = commandFailure(command ?? null, error);
  print(result);
  process.exitCode = result.error.code === "invalid_arguments" ? 2 : 1;
}
