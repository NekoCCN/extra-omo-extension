import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { getNodeValue, parseTree } from "jsonc-parser";

export const RESTRICTED_MODES = Object.freeze(["senpi", "chat"]);
const MODE_ENV = "OMO_RESTRICTED_SESSION_MODE";
const AGENT_DIR_ENVS = ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"];
const SESSION_DIR_ENV = "OMO_CODING_AGENT_SESSION_DIR";
export const READ_TOOLS = Object.freeze(["read", "grep", "find", "ls", "web_search", "webfetch", "request_user_input", "ask_user_question"]);
const MAX_STATE_FILE_BYTES = 4 * 1024 * 1024;

// Deliberately allow only the single-session options whose parsing we know. In particular, unknown
// extension flags may create RPC/delegation surfaces even when the tools themselves are hidden.
const SESSION_FLAGS = new Set([
  "-c", "--continue", "-r", "--resume", "--no-session", "--offline", "--verbose", "-na", "--no-approve",
  "-ns", "--no-skills", "-np", "--no-prompt-templates", "-nc", "--no-context-files", "--no-themes",
]);
const SESSION_VALUES = new Set([
  "--mode", "--tui-mode", "--provider", "--model", "--models", "--thinking", "--api-key", "--use-theme",
  "--theme", "--system-prompt", "--append-system-prompt", "--prompt-template", "--name", "-n",
  "--session", "--session-id", "--session-dir", "--fork", "--skill",
]);
const STOCK_COMMANDS = new Set([
  "account", "app-server", "auth", "config", "daemon", "doctor", "host", "install", "list", "login",
  "logout", "models", "remote", "remove", "schedule", "session-of-pid", "setup", "sync", "telemetry",
  "thread", "ulw-loop", "uninstall", "update", "whoami", "__device-service-bootstrap",
]);

export function launchModeFromEnv(env = process.env) {
  const mode = env[MODE_ENV];
  // Legacy launchers must never fall through to the full OmO mode.
  if (mode === "purechat") return "chat";
  if (mode === "pure" || mode === "liner") return "senpi";
  return RESTRICTED_MODES.includes(mode) ? mode : undefined;
}

function validateArgs(mode, args, noSkills) {
  if (STOCK_COMMANDS.has(args[0])) throw new Error(`${args[0]} is not supported with --session-mode ${mode}.`);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-") || SESSION_FLAGS.has(arg)) continue;
    if (!SESSION_VALUES.has(arg) || (noSkills && arg === "--skill")) {
      throw new Error(`${arg.split("=", 1)[0]} is not supported with --session-mode ${mode}.`);
    }
    const value = args[++i];
    if (!value || value.startsWith("-")) throw new Error(`${arg} requires a value that does not start with '-'.`);
    if (arg === "--mode" && value !== "text" && value !== "rpc") {
      throw new Error("Restricted sessions support only interactive TUI (--mode text) and stdio --mode rpc.");
    }
  }
}

function stateFile(path) {
  // Do not follow links or open devices/FIFOs when snapshotting auth, models, and startup policy.
  let entry;
  try { entry = lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  if (!entry.isFile()) throw new Error(`${path} must be a regular file, not a symlink.`);
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error(`${path} is no longer the expected regular file.`);
    }
    if (opened.size > MAX_STATE_FILE_BYTES) throw new Error(`${path} is too large to snapshot.`);
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) return bytes.subarray(0, offset);
      offset += count;
    }
    throw new Error(`${path} grew while being snapshotted; retry the launch.`);
  } finally { closeSync(fd); }
}

function loadSettings(agentDir) {
  for (const name of ["settings.jsonc", "settings.json"]) {
    const path = join(agentDir, name);
    const bytes = stateFile(path);
    if (bytes === undefined) continue;
    const errors = [];
    const root = parseTree(bytes.toString("utf8").replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
    if (errors.length) throw new Error(`Cannot snapshot ${path}: invalid JSONC.`);
    if (root?.type !== "object") {
      throw new Error(`${path} must contain a JSON object for a restricted launch.`);
    }
    return getNodeValue(root);
  }
  return {};
}

function resolveHomePath(path, home, base = process.cwd()) {
  return path === "~" ? home : /^~[/\\]/.test(path) ? resolve(home, path.slice(2)) : resolve(base, path);
}

/**
 * Prepare a dedicated stock OmO launch, never an attach or an ACP overlay. Supply extensionPath
 * only from the trusted launcher, never from user argv. Always call cleanup after the process exits.
 * The read/search ceiling applies to the model's tool registry. The planning guide blocks the
 * separate user-facing Bash input in Chat. --no-approve skips project settings,
 * permissions and resources. Session storage defaults to this cwd's original bucket;
 * cross-project session discovery may require an explicit --session path. Snapshot changes are
 * not written back to the user's original settings or auth.
 */
export function prepareLaunchProfile(mode, args, env, { extensionPath } = {}) {
  const selected = launchModeFromEnv({ [MODE_ENV]: mode });
  if (!selected) throw new Error(`Invalid restricted session mode: ${mode}.`);
  const noSkills = mode !== "liner"; // Preserve the old CLI profile without exposing a sixth choice.
  const readOnly = selected === "chat";
  const end = args.indexOf("--");
  const before = args.slice(0, end === -1 ? args.length : end);
  const after = end === -1 ? [] : args.slice(end);
  validateArgs(mode, before, noSkills);

  // --no-extensions suppresses discovery, but does not suppress native builtins or stock OmO's
  // explicit plugin. Loading arbitrary user extensions could defeat the native policy.
  const policy = ["--no-extensions"];
  if (extensionPath !== undefined) {
    if (!isAbsolute(extensionPath) || basename(extensionPath) !== "index.js" || basename(dirname(extensionPath)) !== "planning-guide") {
      throw new Error("extensionPath must be the absolute path to the trusted planning-guide/index.js.");
    }
    policy.push("--extension", extensionPath);
  }
  if (readOnly) policy.push("--tools", READ_TOOLS.join(","));
  if (mode === "liner") policy.push("--exclude-tools", "eval");
  policy.push("--no-approve");
  if (noSkills) policy.push("--no-skills");

  // On stock 5.1.99 CLI extension flags are applied AFTER extension registration. In real
  // startups --no-omo-task is rejected and --omo-senpi-task-disabled leaves the task engine live.
  // The product's startup env gate is the only verified way to stop those registrations, their
  // RPC aliases and the product's bundled skills. It also removes OmO's default MCP registrations
  // (native MCP is still available in legacy liner) and pure's in-process OmO task components.
  const childEnv = { ...env, [MODE_ENV]: selected, OMO_SENPI_DISABLED: "1" };
  delete childEnv.OMO_EXTERNAL_SUBAGENTS_MANIFEST;
  const preparedArgs = [...before, ...policy, ...after];

  const home = env.HOME || env.USERPROFILE || homedir();
  const originalAgent = AGENT_DIR_ENVS.map((name) => env[name]?.trim()).find(Boolean);
  const agentDir = originalAgent ? resolve(originalAgent) : join(home, ".omo", "agent");
  const settings = loadSettings(agentDir);
  const disabled = settings.disabledBuiltinExtensions ?? [];
  if (!Array.isArray(disabled) || disabled.some((id) => typeof id !== "string")) {
    throw new Error("disabledBuiltinExtensions must be an array of builtin names for a restricted launch.");
  }
  // Codemode and ImageGen independently contribute bundled skills during resources_discover.
  settings.disabledBuiltinExtensions = [...new Set([...disabled, "hooks", "rules", ...(noSkills ? ["mcp", "codemode", "imagegen"] : [])])];
  delete settings.extensions;
  delete settings.packages;
  if (noSkills) {
    delete settings.skills;
    settings.enableSkillCommands = false;
    delete childEnv.OMO_BUNDLED_SKILLS_DIR;
  } else {
    // Relative global skill paths originally resolved from the user's agent directory.
    const skillPaths = Array.isArray(settings.skills) ? settings.skills : settings.skills?.customDirectories;
    if (Array.isArray(skillPaths)) {
      const rebased = skillPaths.map((path) => typeof path === "string" ? resolveHomePath(path, home, agentDir) : path);
      if (Array.isArray(settings.skills)) settings.skills = rebased;
      else settings.skills.customDirectories = rebased;
    }
  }

  const configuredSessions = [env[SESSION_DIR_ENV], settings.sessionDir].find((path) => typeof path === "string" && path.length > 0);
  const cwdBucket = `--${process.cwd().replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  childEnv[SESSION_DIR_ENV] = configuredSessions ? resolveHomePath(configuredSessions, home) : join(agentDir, "sessions", cwdBucket);

  const snapshot = mkdtempSync(join(tmpdir(), "omo-restricted-"));
  const cleanup = () => rmSync(snapshot, { force: true, recursive: true });
  try {
    for (const name of AGENT_DIR_ENVS) childEnv[name] = snapshot;
    writeFileSync(join(snapshot, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    const files = ["auth.json", "models.json", "models-store.json", ...(noSkills ? [] : ["mcp.json"])];
    for (const file of files) {
      const data = stateFile(join(agentDir, file));
      if (data !== undefined) writeFileSync(join(snapshot, file), data, { mode: 0o600, flag: "wx" });
    }
    if (!noSkills) {
      const skillsDir = join(agentDir, "skills");
      try { if (lstatSync(skillsDir)) symlinkSync(skillsDir, join(snapshot, "skills"), "junction"); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    return { args: preparedArgs, env: childEnv, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
