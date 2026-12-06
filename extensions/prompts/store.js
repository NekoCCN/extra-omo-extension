import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { CommandError, requireFields } from "../shared/command.js";

export const promptsFile = "prompts.json";
export const promptModes = Object.freeze(["start-and-compact", "always"]);

const storeActions = Object.freeze(["list", "get", "add", "update", "remove"]);
const actionFields = Object.freeze({
  list: ["action"],
  get: ["action", "name"],
  add: ["action", "name", "text", "mode", "enabled"],
  update: ["action", "name", "nextName", "text", "mode", "enabled"],
  remove: ["action", "name", "confirm"],
});
const storeKeys = new Set(["version", "prompts"]);
const entryKeys = new Set(["name", "text", "mode", "enabled"]);
const lockOptions = Object.freeze({
  realpath: false, stale: 30_000, update: 10_000,
  retries: { retries: 25, factor: 1.15, minTimeout: 10, maxTimeout: 60 },
});
const forbiddenNameChars = /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u;
const forbiddenTextChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;

const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const summarizePrompt = ({ name, mode, enabled }) => ({ name, mode, enabled });
const failIf = (condition, code, message) => { if (condition) throw new CommandError(code, message); };

function resolveStorePath(agentDir) {
  failIf(typeof agentDir !== "string" || agentDir.trim().length === 0 || agentDir.includes("\0"),
    "invalid_arguments", "Missing a valid agent directory.");
  return join(agentDir, promptsFile);
}

function validateName(value, label = "name", code = "invalid_arguments") {
  failIf(typeof value !== "string" || value.length === 0 || value.trim() !== value || forbiddenNameChars.test(value),
    code, `Expected ${label} to be a non-empty string without leading/trailing whitespace or control characters.`);
  return value;
}

function validateText(value, code = "invalid_arguments") {
  failIf(typeof value !== "string" || value.trim().length === 0 || forbiddenTextChars.test(value),
    code, "Expected prompt text to be non-blank without invalid control characters.");
  return value;
}

function validateMode(value, code = "invalid_arguments") {
  failIf(typeof value !== "string" || !promptModes.includes(value),
    code, `Expected mode to be one of: ${promptModes.join(", ")}.`);
  return value;
}

function validateBoolean(value, label, code = "invalid_arguments") {
  failIf(typeof value !== "boolean", code, `Expected ${label} to be a boolean.`);
  return value;
}

function parseStore(source) {
  let doc;
  try { doc = JSON.parse(source.replace(/^\uFEFF/u, "")); }
  catch (error) {
    if (error instanceof SyntaxError) throw new CommandError("command_failed", `The prompt library (${promptsFile}) is not valid JSON.`);
    throw error;
  }
  failIf(!isRecord(doc) || !Object.keys(doc).every((key) => storeKeys.has(key)) || doc.version !== 1 || !Array.isArray(doc.prompts),
    "command_failed", `The prompt library (${promptsFile}) has an invalid structure.`);
  const seen = new Set();
  const prompts = doc.prompts.map((entry) => {
    failIf(!isRecord(entry) || !Object.keys(entry).every((key) => entryKeys.has(key)),
      "command_failed", `The prompt library (${promptsFile}) contains an invalid entry.`);
    const name = validateName(entry.name, "stored prompt name", "command_failed");
    failIf(seen.has(name), "command_failed", `The prompt library (${promptsFile}) contains duplicate prompt names.`);
    seen.add(name);
    return {
      name,
      text: validateText(entry.text, "command_failed"),
      mode: validateMode(entry.mode, "command_failed"),
      enabled: validateBoolean(entry.enabled, "stored prompt enabled flag", "command_failed"),
    };
  });
  return prompts;
}

function parseCommand(input) {
  failIf(!isRecord(input), "invalid_arguments", "Expected a prompt management request object.");
  const action = input.action === undefined ? "list" : input.action;
  failIf(typeof action !== "string" || !storeActions.includes(action),
    "invalid_arguments", `Expected action to be one of: ${storeActions.join(", ")}.`);
  requireFields(input, actionFields[action]);
  if (action === "list") return { action };
  const name = validateName(input.name, "name");
  if (action === "get") return { action, name };
  if (action === "add") {
    return {
      action, name, text: validateText(input.text),
      mode: input.mode === undefined ? "start-and-compact" : validateMode(input.mode),
      enabled: input.enabled === undefined ? false : validateBoolean(input.enabled, "enabled"),
    };
  }
  if (action === "update") {
    const nextName = input.nextName === undefined ? undefined : validateName(input.nextName, "nextName");
    const text = input.text === undefined ? undefined : validateText(input.text);
    const mode = input.mode === undefined ? undefined : validateMode(input.mode);
    const enabled = input.enabled === undefined ? undefined : validateBoolean(input.enabled, "enabled");
    failIf(nextName === undefined && text === undefined && mode === undefined && enabled === undefined,
      "invalid_arguments", "Update requires at least one of: nextName, text, mode, enabled.");
    return { action, name, nextName, text, mode, enabled };
  }
  failIf(input.confirm !== true, "confirmation_required", "The remove action requires confirm:true.");
  return { action, name };
}

function applyCommand({ prompts }, command) {
  const keep = (result) => ({ nextPrompts: prompts, result });
  if (command.action === "list") {
    return keep({ prompts: prompts.map(summarizePrompt) });
  }
  if (command.action === "get") {
    const found = prompts.find((entry) => entry.name === command.name);
    failIf(!found, "unknown_prompt", `Prompt "${command.name}" does not exist.`);
    return keep({ prompt: found });
  }
  if (command.action === "add") {
    failIf(prompts.some((entry) => entry.name === command.name), "prompt_exists", `Prompt "${command.name}" already exists.`);
    const created = { name: command.name, text: command.text, mode: command.mode, enabled: command.enabled };
    return { nextPrompts: [...prompts, created], result: { prompt: created } };
  }
  if (command.action === "remove") {
    const index = prompts.findIndex((entry) => entry.name === command.name);
    failIf(index === -1, "unknown_prompt", `Prompt "${command.name}" does not exist.`);
    return { nextPrompts: prompts.filter((_, i) => i !== index), result: { removed: command.name } };
  }
  const index = prompts.findIndex((entry) => entry.name === command.name);
  failIf(index === -1, "unknown_prompt", `Prompt "${command.name}" does not exist.`);
  const current = prompts[index];
  const targetName = command.nextName ?? current.name;
  failIf(targetName !== current.name && prompts.some((entry) => entry.name === targetName),
    "prompt_exists", `Prompt "${targetName}" already exists.`);
  const updated = {
    name: targetName, text: command.text ?? current.text,
    mode: command.mode ?? current.mode, enabled: command.enabled ?? current.enabled,
  };
  return {
    nextPrompts: prompts.map((entry, i) => (i === index ? updated : entry)),
    result: { prompt: updated },
  };
}

async function readStoreFile(path) {
  let entry = null;
  try { entry = await lstat(path); } catch (error) { if (error?.code !== "ENOENT") throw error; }
  if (entry === null) return { source: null, mode: 0o600, prompts: [] };
  failIf(!entry.isFile() || entry.isSymbolicLink(), "unsupported", `Refusing to access a non-regular prompt library (${path}).`);
  const source = await readFile(path, "utf8");
  return { source, mode: entry.mode & 0o777, prompts: parseStore(source) };
}

async function acquirePromptLock(path) {
  let lost = false;
  try {
    const release = await lockfile.lock(path, { ...lockOptions, onCompromised() { lost = true; } });
    return {
      assertHeld() { failIf(lost, "conflict", "The prompt library lock was lost; retry."); },
      async release() { if (!lost) await release(); },
    };
  } catch (error) {
    if (error?.code !== "ELOCKED") throw error;
    throw new CommandError("conflict", "Another prompt library writer holds the lock; retry.");
  }
}

async function commitStore(path, { source, mode, nextText, assertHeld }) {
  if (nextText === source) return;
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, nextText, { flag: "wx", mode });
    if (source === null) {
      try { assertHeld(); await link(tmp, path); }
      catch (error) {
        if (error?.code === "EEXIST") throw new CommandError("conflict", "The prompt library was created concurrently; retry.");
        throw error;
      }
      return;
    }
    let currentSource;
    try { currentSource = await readFile(path, "utf8"); }
    catch (error) {
      if (error?.code === "ENOENT") throw new CommandError("conflict", "The prompt library was removed concurrently; retry.");
      throw error;
    }
    failIf(currentSource !== source, "conflict", "The prompt library changed concurrently; retry.");
    assertHeld();
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  }
}

/** Load all full prompt records from `agentDir/prompts.json`. */
export async function loadPrompts(agentDir) {
  return (await readStoreFile(resolveStorePath(agentDir))).prompts;
}

/** Execute a validated CRUD operation against `agentDir/prompts.json`. */
export async function managePrompts(agentDir, input) {
  const path = resolveStorePath(agentDir);
  const command = parseCommand(input);
  if (command.action === "list" || command.action === "get") {
    return applyCommand(await readStoreFile(path), command).result;
  }
  await mkdir(agentDir, { recursive: true });
  const lock = await acquirePromptLock(path);
  try {
    const state = await readStoreFile(path);
    const { nextPrompts, result } = applyCommand(state, command);
    await commitStore(path, {
      source: state.source, mode: state.mode,
      nextText: `${JSON.stringify({ version: 1, prompts: nextPrompts }, null, 2)}\n`,
      assertHeld: lock.assertHeld,
    });
    return result;
  } finally {
    await lock.release();
  }
}
