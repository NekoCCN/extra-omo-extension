// Hard contract for every ACP backend admitted to this compatibility layer.
//
// ACP itself has no field for skills. A client cannot hand an agent a skill
// catalogue: skills are discovered by the agent from disk, and the only
// protocol-level lever a client has is the session working directory plus the
// `mcpServers` array on `session/new` (see ACP v1/v2 session setup). So the
// honest contract has two different halves:
//
//   - MCP is a protocol obligation. The layer has to send the operator's
//     configured servers on `session/new` and must not invent them.
//   - Skills are a discovery obligation on the agent. The layer cannot inject
//     them; it can only bind the workspace and home, and then report, without
//     guessing, whether the agent can reach them.
//
// A backend that satisfies neither half is not an ACP-compatible backend for
// this layer; it is that vendor's private integration. `auditBackend` is the
// single place that decides, so every backend is judged by one rule set rather
// than by what one preset happens to do.

/** What the layer demands of any backend before calling it compatible. */
export const ACP_LAYER_CONTRACT = Object.freeze({
  version: 1,
  requires: Object.freeze([
    // The peer must speak the wire version the layer negotiates.
    "protocol-version-negotiated",
    // The layer must be able to deliver operator MCP servers, or the operator
    // must be told the peer cannot receive them.
    "mcp-servers-forwarded-or-refused",
    // Skills cannot be pushed. The layer must bind cwd and report whether the
    // agent can reach global and project skills, or say it cannot tell.
    "skills-discovery-bound-and-reported",
  ]),
});

const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const MCP_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;
// HTTP header names follow RFC 7230 tokens, so they may contain hyphens
// (`X-API-Key`). Env names may not, which is why the two are separate.
const MCP_HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u;
const MCP_MAX_SERVERS = 64;
const MCP_MAX_ARGS = 128;
const MCP_MAX_ENV = 64;
const MCP_MAX_URL = 2048;
const MAX_TEXT = 256;

const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const clipped = (value, max = MAX_TEXT) => (typeof value === "string" ? value.slice(0, max) : undefined);

// Only the transports the protocol defines. Anything else is a vendor shape
// this layer refuses rather than forwards.
function normalizeServer(name, entry) {
  if (!MCP_NAME.test(name) || !isRecord(entry)) return { ok: false, name: clipped(name) };
  const type = entry.type ?? (entry.url ? "http" : "stdio");
  if (type === "stdio") {
    if (typeof entry.command !== "string" || !entry.command.trim() || entry.command.length > MCP_MAX_URL) return { ok: false, name };
    const args = entry.args === undefined ? [] : entry.args;
    if (!Array.isArray(args) || args.length > MCP_MAX_ARGS || args.some((arg) => typeof arg !== "string" || arg.length > MCP_MAX_URL)) return { ok: false, name };
    const server = { name, command: entry.command, args: [...args] };
    if (entry.env !== undefined) {
      if (!isRecord(entry.env)) return { ok: false, name };
      const keys = Object.keys(entry.env);
      if (keys.length > MCP_MAX_ENV || keys.some((key) => !MCP_ENV_KEY.test(key) || typeof entry.env[key] !== "string")) return { ok: false, name };
      server.env = { ...entry.env };
    }
    return { ok: true, server };
  }
  if (type === "http" || type === "sse") {
    if (typeof entry.url !== "string" || !entry.url.trim() || entry.url.length > MCP_MAX_URL) return { ok: false, name };
    const server = { name, type, url: entry.url };
    if (entry.headers !== undefined) {
      if (!isRecord(entry.headers)) return { ok: false, name };
      const keys = Object.keys(entry.headers);
      if (keys.length > MCP_MAX_ENV || keys.some((key) => !MCP_HEADER_NAME.test(key) || typeof entry.headers[key] !== "string")) return { ok: false, name };
      server.headers = { ...entry.headers };
    }
    return { ok: true, server };
  }
  return { ok: false, name };
}

/**
 * Normalize operator MCP configuration into ACP `mcpServers`.
 *
 * Accepts the `{ mcpServers: {...} }` shape in `~/.omo/agent/mcp.json` and the
 * bare map. Returns accepted servers plus, by name only, everything it refused.
 * Names and reasons never carry server text, headers, env values, or tokens.
 */
export function normalizeMcpServers(source) {
  const map = isRecord(source) && isRecord(source.mcpServers) ? source.mcpServers : source;
  if (!isRecord(map)) return { servers: [], refused: [], truncated: false };
  const names = Object.keys(map).sort();
  const servers = [];
  const refused = [];
  let truncated = false;
  for (const name of names) {
    if (servers.length >= MCP_MAX_SERVERS) { truncated = true; break; }
    const result = normalizeServer(name, map[name]);
    if (result.ok) servers.push(result.server);
    else refused.push(result.name ?? "invalid-name");
  }
  return { servers, refused, truncated };
}

/**
 * Report whether a backend can meet the skills/MCP half of the contract.
 *
 * This function only states what is knowable. It never claims an agent loaded
 * a skill it was not observed loading, and it never invents MCP servers.
 *
 * @param {object} input
 * @param {string} input.cwd              workspace bound to the session
 * @param {string} [input.home]           home bound for the session, if any
 * @param {object} [input.mcpSource]      operator MCP config (raw shape)
 * @param {boolean} [input.homeShared]    whether home was forwarded to the child
 * @param {boolean} [input.projectSkillsVisible]  whether project skill dirs exist
 * @param {boolean} [input.globalSkillsVisible]   whether global skill dirs exist
 */
export function auditBackend(input = {}) {
  const mcp = normalizeMcpServers(input.mcpSource);
  const homeShared = input.homeShared === true;
  // A skill directory existing is not a skill being loaded. Report reach, and
  // say plainly that loading is unverified.
  const reach = (visible) => (visible === true ? "bound-unverified" : "unknown");
  return {
    contractVersion: ACP_LAYER_CONTRACT.version,
    workspace: {
      cwd: clipped(input.cwd),
      // Binding the workspace is what makes project skills addressable at all.
      projectSkills: reach(input.projectSkillsVisible),
    },
    home: {
      shared: homeShared,
      globalSkills: homeShared ? reach(input.globalSkillsVisible) : "unreachable",
    },
    mcp: {
      // Counts and names only; no command lines, URLs, headers or env values.
      forwarded: mcp.servers.length,
      names: mcp.servers.map((server) => server.name),
      refused: mcp.refused,
      truncated: mcp.truncated,
    },
  };
}

/**
 * Rewrite standard ACP `mcpServers` into a backend's private dialect.
 *
 * Neither Qoder nor CodeBuddy accepts the portable `{name, command, args}`
 * shape. Both demand `type: "acp"` (they do not accept `stdio`), an empty
 * `url`, array-shaped `headers` and `env`, and an id field that differs by
 * vendor (`id` for Qoder, `serverId` for CodeBuddy). These are vendor
 * spellings, not ACP: a backend that needs one is not standard-compatible for
 * MCP, and the audit keeps saying so.
 *
 * `dialect` must be requested explicitly. `undefined` keeps the standard shape.
 */
export const MCP_DIALECTS = Object.freeze(["qoder", "codebuddy"]);

export function toDialectServers(servers, dialect) {
  if (!Array.isArray(servers)) return [];
  if (dialect === undefined || dialect === "standard") return servers;
  if (!MCP_DIALECTS.includes(dialect)) throw new TypeError(`Unsupported MCP dialect: ${dialect}`);
  const idKey = dialect === "codebuddy" ? "serverId" : "id";
  return servers.map((server) => {
    const headers = server.headers !== undefined
      ? Object.entries(server.headers).map(([name, value]) => ({ name, value }))
      : [];
    const env = server.env !== undefined
      ? Object.entries(server.env).map(([name, value]) => ({ name, value }))
      : [];
    return {
      [idKey]: server.name,
      name: server.name,
      type: "acp",
      url: server.url ?? "",
      headers,
      env,
      ...(server.command === undefined ? {} : { command: server.command }),
      ...(server.args === undefined ? {} : { args: server.args }),
    };
  });
}

/** True only when every required dimension is satisfied or explicitly refused. */
export function contractSatisfied(audit) {
  return isRecord(audit) &&
    isRecord(audit.workspace) && audit.workspace.projectSkills !== "unknown" &&
    isRecord(audit.home) && audit.home.globalSkills !== "unknown" &&
    isRecord(audit.mcp) && Array.isArray(audit.mcp.refused);
}
