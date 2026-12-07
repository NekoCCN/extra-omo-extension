// Shared helpers for ready-to-use ACP presets.
//
// The ACP stdio transport inherits only a fixed safe allowlist and then applies
// the caller's explicit `env` overlay (see `acp/stdio.js`). A vendor CLI finds
// its own login under the user's home directory, so a preset must forward the
// home variables deliberately. That is environment hygiene only: forwarding
// them hands the child the same filesystem and credentials your shell has and
// is not a sandbox. Presets therefore forward nothing until you opt in.
const HOME_KEYS = [
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
];
const SHARE_HOME_FLAG = "OMO_ACP_PRESET_SHARE_HOME";

/** Copy the home variables the vendor CLI needs, only when opted in. */
export function presetEnv(vendorKeys = []) {
  const env = {};
  if (process.env[SHARE_HOME_FLAG] === "1") {
    for (const key of HOME_KEYS) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
  }
  for (const key of vendorKeys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/** Parse a JSON string argv override, falling back to the documented default. */
export function presetArgs(value, fallback) {
  if (value === undefined || value === "") return [...fallback];
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw new TypeError("ACP preset args must be a JSON string array"); }
  if (!Array.isArray(parsed) || parsed.some((arg) => typeof arg !== "string")) throw new TypeError("ACP preset args must be a JSON string array");
  return parsed;
}

/** Resolve the executable: an explicit override, else the vendor default. */
export function presetCommand(value, fallback) {
  if (value === undefined || value === "") return fallback;
  if (typeof value !== "string" || !value.trim()) throw new TypeError("ACP preset command must be a non-empty string");
  return value;
}
