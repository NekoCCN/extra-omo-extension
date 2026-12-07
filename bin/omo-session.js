#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function splitSessionMode(argv) {
  const args = [];
  let mode;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      args.push(...argv.slice(i));
      break;
    }
    if (arg !== "--session-mode" && !arg.startsWith("--session-mode=")) {
      args.push(arg);
      continue;
    }
    if (mode !== undefined) throw new Error("Use --session-mode only once.");
    mode = arg === "--session-mode" ? argv[++i] : arg.slice("--session-mode=".length);
    if (!mode || mode.startsWith("-")) throw new Error("--session-mode requires a mode.");
  }
  return { mode, args };
}

export async function runRestrictedSession(executable, mode, args, env = process.env) {
  const { prepareLaunchProfile } = await import("../extensions/planning-guide/launch-profile.js");
  const extensionPath = fileURLToPath(new URL("../extensions/planning-guide/index.js", import.meta.url));
  const profile = await prepareLaunchProfile(mode, args, env, { extensionPath });
  const isScript = /\.(?:js|mjs|cjs)$/i.test(executable);
  const child = spawn(isScript ? process.execPath : executable,
    isScript ? [executable, ...profile.args] : profile.args,
    { env: profile.env, stdio: "inherit" });
  const signals = ["SIGINT", "SIGTERM", ...(process.platform === "win32" ? [] : ["SIGHUP"])];
  const listeners = signals.map((signal) => [signal, () => child.kill(signal)]);
  for (const [signal, handler] of listeners) process.on(signal, handler);
  try {
    return await new Promise((accept, reject) => {
      child.once("error", reject);
      child.once("close", (code) => accept(code ?? 1));
    });
  } finally {
    for (const [signal, handler] of listeners) process.off(signal, handler);
    await profile.cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { mode, args } = splitSessionMode(process.argv.slice(2));
    if (!mode) throw new Error("Usage: omo-session --session-mode <liner|chat|pure|purechat> [OmO options]");
    process.exitCode = await runRestrictedSession(process.env.OMO_EXT_OMO || "omo", mode, args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
