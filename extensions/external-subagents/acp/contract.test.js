// The layer-wide contract: what every admitted ACP backend must satisfy for
// MCP and skills, and what the layer refuses to pretend about either.
import { expect, test } from "bun:test";
import { ACP_LAYER_CONTRACT, auditBackend, contractSatisfied, normalizeMcpServers, toDialectServers } from "./contract.js";
import { defineAcpAdapter } from "./adapter.js";

const SECRET = "sk-live-SECRET-abc123";
const TOKEN = "Bearer-TOKEN-xyz789";

test("the contract names the two halves it actually enforces", () => {
  expect(ACP_LAYER_CONTRACT.requires).toContain("mcp-servers-forwarded-or-refused");
  expect(ACP_LAYER_CONTRACT.requires).toContain("skills-discovery-bound-and-reported");
});

test("stdio, http and sse servers are normalized to the protocol shape", () => {
  const { servers, refused } = normalizeMcpServers({
    mcpServers: {
      local: { command: "node", args: ["server.js"], env: { API_KEY: "v" } },
      remote: { type: "http", url: "https://x.example/mcp", headers: { Authorization: "Bearer a" } },
      legacy: { url: "https://y.example/mcp" },
      old: { type: "sse", url: "https://z.example/sse" },
    },
  });
  expect(servers).toEqual([
    { name: "legacy", type: "http", url: "https://y.example/mcp" },
    { name: "local", command: "node", args: ["server.js"], env: { API_KEY: "v" } },
    { name: "old", type: "sse", url: "https://z.example/sse" },
    { name: "remote", type: "http", url: "https://x.example/mcp", headers: { Authorization: "Bearer a" } },
  ]);
  expect(refused).toEqual([]);
});

test("an unsupported transport is refused by name, never forwarded", () => {
  const { servers, refused } = normalizeMcpServers({ weird: { type: "websocket", url: "wss://x" }, ok: { command: "x" } });
  expect(servers.map((server) => server.name)).toEqual(["ok"]);
  expect(refused).toEqual(["weird"]);
});

test("hyphenated HTTP header names are accepted while env names stay strict", () => {
  const { servers, refused } = normalizeMcpServers({
    api: { type: "http", url: "https://x/mcp", headers: { "X-API-Key": "v", Authorization: "Bearer t" } },
    badEnv: { command: "x", env: { "X-API-Key": "v" } },
  });
  expect(servers).toEqual([{ name: "api", type: "http", url: "https://x/mcp", headers: { "X-API-Key": "v", Authorization: "Bearer t" } }]);
  expect(refused).toEqual(["badEnv"]);
});

test("malformed names, commands and env are refused and never echoed", () => {
  const { servers, refused } = normalizeMcpServers({
    "bad name": { command: "x" },
    "": { command: "x" },
    noCommand: { type: "stdio" },
    badEnv: { command: "x", env: { "1BAD": "y" } },
    badUrl: { type: "http", url: 5 },
    "ok-one": { command: "x" },
  });
  expect(servers.map((server) => server.name)).toEqual(["ok-one"]);
  expect(refused).toContain("bad name");
  expect(refused).toContain("noCommand");
  expect(refused).toContain("badEnv");
  expect(refused).toContain("badUrl");
});

test("the server cap is enforced and reported, not silently dropped", () => {
  const many = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`s${i}`, { command: "x" }]));
  const { servers, truncated } = normalizeMcpServers(many);
  expect(servers).toHaveLength(64);
  expect(truncated).toBe(true);
});

test("the audit reports counts and names only, never commands, urls or tokens", () => {
  const audit = auditBackend({
    cwd: "/work/project",
    homeShared: true,
    globalSkillsVisible: true,
    projectSkillsVisible: true,
    mcpSource: { mcpServers: {
      remote: { type: "http", url: `https://x/${SECRET}`, headers: { Authorization: TOKEN } },
      local: { command: "node", args: [SECRET], env: { TOKEN } },
    } },
  });
  const json = JSON.stringify(audit);
  expect(json).not.toContain(SECRET);
  expect(json).not.toContain(TOKEN);
  expect(json).not.toContain("node");
  expect(audit.mcp).toEqual({ forwarded: 2, names: ["local", "remote"], refused: [], truncated: false });
});

test("skills reach is reported as bound-but-unverified, never as loaded", () => {
  const audit = auditBackend({ cwd: "/w", homeShared: true, globalSkillsVisible: true, projectSkillsVisible: true });
  expect(audit.workspace.projectSkills).toBe("bound-unverified");
  expect(audit.home.globalSkills).toBe("bound-unverified");
  expect(JSON.stringify(audit)).not.toMatch(/loaded|available|enabled/);
});

test("without a shared home, global skills are reported unreachable rather than assumed", () => {
  const audit = auditBackend({ cwd: "/w", homeShared: false, globalSkillsVisible: true, projectSkillsVisible: true });
  expect(audit.home.globalSkills).toBe("unreachable");
  expect(audit.home.shared).toBe(false);
});

test("an unknown reach keeps the contract unsatisfied instead of guessing", () => {
  expect(contractSatisfied(auditBackend({ cwd: "/w", homeShared: true }))).toBe(false);
  const explicit = auditBackend({ cwd: "/w", homeShared: true, globalSkillsVisible: true, projectSkillsVisible: true });
  expect(contractSatisfied(explicit)).toBe(true);
});

test("the adapter exposes the audit and the mcp servers it will send", () => {
  const adapter = defineAcpAdapter({
    command: "true",
    backend: "qoder",
    mcpSource: { mcpServers: { one: { command: "a" }, bad: { type: "x" } } },
    skills: { globalSkillsVisible: true, projectSkillsVisible: false },
  });
  expect(adapter.mcpServers).toEqual([{ name: "one", command: "a", args: [] }]);
  const audit = adapter.audit({ cwd: "/w", homeShared: false });
  expect(audit.mcp.names).toEqual(["one"]);
  expect(audit.mcp.refused).toEqual(["bad"]);
  expect(audit.workspace.projectSkills).toBe("unknown");
  expect(audit.home.globalSkills).toBe("unreachable");
});

test("an adapter with no mcp config sends an empty list rather than inventing servers", () => {
  const adapter = defineAcpAdapter({ command: "true" });
  expect(adapter.mcpServers).toEqual([]);
});


test("the standard dialect is untouched and an unknown dialect is refused", () => {
  const servers = [{ name: "x", command: "node", args: [] }];
  expect(toDialectServers(servers, undefined)).toBe(servers);
  expect(() => toDialectServers(servers, "mystery")).toThrow(/Unsupported MCP dialect/);
});

test("qoder dialect uses id, acp type, empty url and array headers/env", () => {
  const [server] = toDialectServers([
    { name: "cg", command: "codegraph", args: ["serve"], env: { K: "v" } },
  ], "qoder");
  expect(server).toEqual({
    id: "cg", name: "cg", type: "acp", url: "", headers: [],
    env: [{ name: "K", value: "v" }], command: "codegraph", args: ["serve"],
  });
});

test("codebuddy dialect uses serverId and array headers", () => {
  const [server] = toDialectServers([
    { name: "tf", type: "http", url: "https://x/mcp", headers: { "X-API-Key": "v" } },
  ], "codebuddy");
  expect(server.serverId).toBe("tf");
  expect(server.id).toBeUndefined();
  expect(server.type).toBe("acp");
  expect(server.headers).toEqual([{ name: "X-API-Key", value: "v" }]);
});

test("a dialect adapter still reports the standard compatibility gap", () => {
  const adapter = defineAcpAdapter({
    command: "true", backend: "qoder", mcpDialect: "qoder",
    mcpSource: { mcpServers: { one: { command: "a" } } },
  });
  expect(adapter.mcpDialect).toBe("qoder");
  expect(adapter.mcpServers).toEqual([{ name: "one", command: "a", args: [] }]);
});
