import { randomUUID } from "node:crypto";
import { link, lstat, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyEdits, modify, parse as parseJsonc } from "jsonc-parser";
import lockfile from "proper-lockfile";
import { CommandError, requireFields } from "../shared/command.js";
import { preview, setLimit } from "./config.js";

export const machineActions = ["show", "preview", "set", "reset"];
export const settingsJson = "settings.json";
export const settingsJsonc = "settings.jsonc";

/**
 * @param {{model?: {provider?: unknown, id?: unknown, contextWindow?: unknown},
 *   getContextUsage?: () => {contextWindow?: unknown} | undefined}} ctx
 */
export function resolveModelWindow(ctx) {
  const provider = ctx.model?.provider;
  const id = ctx.model?.id;
  const model = typeof provider === "string" && typeof id === "string" ? `${provider}/${id}` : undefined;
  const live = ctx.getContextUsage?.()?.contextWindow;
  const window = live ?? ctx.model?.contextWindow;
  if (model === undefined || !Number.isSafeInteger(window) || window <= 0) {
    throw new CommandError("unsupported", "The current model does not report a usable context window.");
  }
  return { model, window };
}

/** @param {unknown} value */
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} config global settings object @returns {Record<string, unknown>} the compaction subtree */
function compactionOf(config) {
  if (!isRecord(config)) return {};
  const inner = config.compaction;
  return isRecord(inner) ? inner : {};
}

/** @param {Record<string, unknown>} compaction @param {string} model @param {number} window */
export function summarize(compaction, model, window) {
  const state = preview(compaction ?? {}, model, window);
  return {
    model, window,
    baseline: state.baseline,
    limit: state.limit,
    trigger: state.trigger,
    reserve: state.reserve,
    override: state.override ?? null,
  };
}

/**
 * Pure machine operation over an already-loaded settings object. Never touches
 * the filesystem and never compacts; the caller writes `next` when it differs.
 * `config` is the global settings object; every receipt summarizes only its
 * `compaction` subtree so show/preview/set/reset agree on the same values.
 * @param {Record<string, unknown>} input
 * @param {Record<string, unknown>} config global settings object
 * @param {string} model
 * @param {number} window
 * @returns {{result: Record<string, unknown>, next: Record<string, unknown> | undefined}}
 */
export function machineAction(input, config, model, window) {
  requireFields(input, ["action", "percent", "confirm"]);
  const { action = "show", percent, confirm } = input;
  if (typeof action !== "string" || !machineActions.includes(action)) {
    throw new CommandError("invalid_arguments", "Expected action to be one of: show, preview, set, reset.");
  }
  const compaction = compactionOf(config);
  if (action === "show") {
    if (percent !== undefined || confirm !== undefined) {
      throw new CommandError("invalid_arguments", "Show takes no percent or confirm fields.");
    }
    return { result: { action, ...summarize(compaction, model, window) }, next: undefined };
  }
  if (action === "preview") {
    if (confirm !== undefined) {
      throw new CommandError("invalid_arguments", "Preview takes no confirm field.");
    }
    if (percent === undefined) {
      throw new CommandError("invalid_arguments",
        "Preview requires an integer percent within the engine baseline range; show reports the current value.");
    }
    return {
      result: {
        action, model, window,
        percent,
        current: summarize(compaction, model, window),
        proposed: summarize(applyPercent(config, model, window, percent).compaction ?? {}, model, window),
      },
      next: config,
    };
  }
  if (confirm !== true) {
    throw new CommandError("confirmation_required", `The ${action} action requires confirm:true.`);
  }
  if (action === "set") {
    if (percent === undefined) {
      throw new CommandError("invalid_arguments",
        "Set requires an integer percent within the engine baseline range.");
    }
    const applied = applyPercent(config, model, window, percent);
    const changed = JSON.stringify(applied) !== JSON.stringify(config);
    const next = changed ? applied : config;
    return {
      result: {
        action, model, window, changed,
        percent,
        previous: summarize(compaction, model, window),
        current: summarize(next.compaction ?? {}, model, window),
      },
      next,
    };
  }
  if (percent !== undefined) {
    throw new CommandError("invalid_arguments", "Reset takes no percent field.");
  }
  const next = setLimit(config, model, window, undefined);
  const changed = next !== config;
  return {
    result: {
      action, model, window, changed,
      previous: summarize(compaction, model, window),
      current: summarize(next.compaction ?? {}, model, window),
    },
    next,
  };
}

/** @param {Record<string, unknown>} config @param {string} model @param {number} window @param {unknown} percent */
function applyPercent(config, model, window, percent) {
  let checked;
  try {
    checked = setLimit(config, model, window, percent);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new CommandError("invalid_arguments", "Expected an integer percent within the engine baseline range.");
    }
    throw error;
  }
  return checked;
}

/**
 * Parse user settings text with JSONC support (comments and trailing commas).
 * @param {string} source exact file content
 * @param {string} file file name used in error messages
 */
export function parseUserSettings(source, file = settingsJson) {
  const errors = [];
  const value = parseJsonc(source.replace(/^\uFEFF/u, ""), errors,
    { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    throw new CommandError("command_failed", `The user settings file (${file}) is not valid JSONC.`);
  }
  if (!isRecord(value)) {
    throw new CommandError("command_failed", `The user settings file (${file}) is not a JSON object.`);
  }
  return value;
}

/**
 * Select the user settings file the native host itself would read: an existing
 * `settings.jsonc` wins over `settings.json`; a missing file defaults to
 * `settings.json`. Never creates a shadow file next to an authoritative JSONC.
 * @param {string} agentDir
 * @returns {Promise<{path: string, file: string, source: string | null, value: Record<string, unknown>}>}
 */
export async function loadUserSettings(agentDir) {
  const jsoncPath = join(agentDir, settingsJsonc);
  const jsonPath = join(agentDir, settingsJson);
  let path = null;
  for (const candidate of [jsoncPath, jsonPath]) {
    try {
      await stat(candidate);
      path = candidate;
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (path === null) return { path: jsonPath, file: settingsJson, source: null, value: {} };
  const file = path.endsWith(".jsonc") ? settingsJsonc : path.endsWith(".json") ? settingsJson : null;
  if (file === null) {
    throw new CommandError("unsupported", `Refusing to edit an unsupported settings file (${path}).`);
  }
  const source = await readFile(path, "utf8");
  return { path, file, source, value: parseUserSettings(source, file) };
}

/** @param {unknown} base @param {unknown} next @param {Array<string | number>} path @param {Array<{path: Array<string | number>, value: unknown}>} ops */
function collectOps(base, next, path, ops) {
  if (isRecord(base) && isRecord(next)) {
    for (const key of Object.keys(base)) {
      if (!Object.hasOwn(next, key)) ops.push({ path: [...path, key], value: undefined });
    }
    for (const key of Object.keys(next)) {
      if (!Object.hasOwn(base, key)) ops.push({ path: [...path, key], value: next[key] });
      else collectOps(base[key], next[key], [...path, key], ops);
    }
    return;
  }
  if (!isDeepStrictEqual(base, next)) ops.push({ path, value: next });
}

/**
 * Render settings text that preserves comments and layout: the exact minimal
 * JSONC edits from the parsed `source` to `next`. A null source creates a new
 * plain-JSON document.
 * @param {string | null} source exact prior file content, or null when absent
 * @param {Record<string, unknown>} next
 */
export function renderSettings(source, next) {
  if (source === null) return `${JSON.stringify(next, null, 2)}\n`;
  const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
  const body = bom ? source.slice(1) : source;
  const current = parseUserSettings(source);
  const ops = [];
  collectOps(current, next, [], ops);
  let text = body;
  for (const op of ops) {
    text = applyEdits(text, modify(text, op.path, op.value,
      { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
  }
  if (!text.endsWith("\n")) text += "\n";
  if (!isDeepStrictEqual(parseUserSettings(text), next)) {
    throw new CommandError("command_failed", "The settings edit could not be rendered without changing other values.");
  }
  return bom + text;
}

// Match Senpi's FileSettingsStorage lockfile-policy for OMO 5.1.84.
const nativeLockOptions = { realpath: false, stale: 30_000, update: 10_000, retries: 0 };

async function acquireSettingsLock(path) {
  let lost = false;
  try {
    const release = await lockfile.lock(path, { ...nativeLockOptions, onCompromised() { lost = true; } });
    return {
      assertHeld() {
        if (lost) throw new CommandError("conflict", "The settings lock was lost; reopen and retry.");
      },
      async release() {
        if (!lost) await release();
      },
    };
  } catch (error) {
    if (error?.code !== "ELOCKED") throw error;
    throw new CommandError("conflict", "Another settings writer holds the lock; reopen and retry.");
  }
}

/**
 * Atomic settings write shared by the TUI and machine paths: serialize
 * with native settings writers, refuse symlinks and non-regular
 * files, recheck the authoritative selection and the exact base inside the
 * lock, preserve the file mode, and never replace an exact concurrent
 * creation. JSONC comments survive; rename keeps the swap atomic.
 * @param {string} path @param {string | null} source exact prior file content, or null when absent
 * @param {Record<string, unknown>} next
 */
export async function writeSettings(path, source, next) {
  const locks = [];
  try {
    // One acquisition order, including an absent file: protect JSONC
    // precedence while a write to JSON is in flight.
    for (const name of [settingsJson, settingsJsonc]) {
      locks.push(await acquireSettingsLock(join(dirname(path), name)));
    }
    await commitSettings(path, source, next, () => locks.forEach((lock) => lock.assertHeld()));
  } finally {
    await Promise.all(locks.map((lock) => lock.release()));
  }
}

/** @param {string} path @param {string | null} source @param {Record<string, unknown>} next @param {() => void} assertHeld */
async function commitSettings(path, source, next, assertHeld) {
  if (path.endsWith(".json") && !path.endsWith(".jsonc")) {
    try {
      await stat(join(dirname(path), settingsJsonc));
      throw new CommandError("conflict", "The user settings source changed while saving; reopen and retry.");
    } catch (error) {
      if (error instanceof CommandError) throw error;
      if (error?.code !== "ENOENT") throw error;
    }
  }
  let entry = null;
  try {
    entry = await lstat(path);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (entry !== null && (!entry.isFile() || entry.isSymbolicLink())) {
    throw new CommandError("unsupported", `Refusing to write a non-regular settings file (${path}).`);
  }
  const mode = entry === null ? 0o600 : entry.mode;
  const exists = entry !== null;
  if (source === null) {
    if (exists) {
      throw new CommandError("conflict", "The settings file was created while saving; reopen and retry.");
    }
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, renderSettings(null, next), { flag: "wx", mode });
      try {
        assertHeld();
        await link(tmp, path);
      } catch (error) {
        if (error?.code === "EEXIST") {
          throw new CommandError("conflict", "The settings file was created while saving; reopen and retry.");
        }
        throw error;
      }
    } finally {
      await unlink(tmp).catch((error) => { if (error?.code !== "ENOENT") throw error; });
    }
    return;
  }
  if (!exists) {
    throw new CommandError("conflict", "The settings file was removed while saving; reopen and retry.");
  }
  if (await readFile(path, "utf8") !== source) {
    throw new CommandError("conflict", "The settings changed while saving; reopen and retry.");
  }
  const text = renderSettings(source, next);
  if (text === source) return;
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text, { flag: "wx", mode });
    if (await readFile(path, "utf8") !== source) {
      throw new CommandError("conflict", "The settings changed while saving; reopen and retry.");
    }
    assertHeld();
    await rename(tmp, path);
  } finally {
    await unlink(tmp).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  }
}
