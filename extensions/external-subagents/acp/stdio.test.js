import { afterEach, expect, test } from "bun:test";
import { openStdio } from "./stdio.js";

const peers = new Set();
afterEach(async () => {
  await Promise.all([...peers].map((peer) => peer.close()));
  peers.clear();
});

function peer(source, options = {}) {
  const result = openStdio({ command: process.execPath, args: ["-e", source], requestTimeoutMs: 1000, shutdownTimeoutMs: 100, ...options });
  peers.add(result);
  return result;
}

const server = `
let buffer = "";
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf("\\n")) >= 0;) {
    const message = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    handle(message);
  }
});
`;

test("multiplexes reversed replies, ordered notifications, and reverse requests", async () => {
  const events = [];
  let reply;
  const replied = new Promise((resolve) => { reply = resolve; });
  const transport = peer(server + `
let first;
function handle(m) {
  if (m.method === "first") { first = m; return; }
  if (m.method === "second") {
    send({jsonrpc:"2.0", method:"note", params:1});
    send({jsonrpc:"2.0", method:"note", params:2});
    send({jsonrpc:"2.0", id:99, method:"ask", params:{n:3}});
    send({jsonrpc:"2.0", id:m.id, result:"second"});
    send({jsonrpc:"2.0", id:first.id, result:"first"});
  } else if (m.id === 99) send({jsonrpc:"2.0", method:"reply", params:m.result});
}`, { onNotification: (method, params) => { events.push([method, params]); if (method === "reply") reply(); }, onRequest: async () => 42 });
  const first = transport.request("first", {});
  const second = transport.request("second", {});
  expect(await Promise.all([first, second])).toEqual(["first", "second"]);
  await replied;
  expect(events).toEqual([["note", 1], ["note", 2], ["reply", 42]]);
});

test("does not forward ambient secrets and writes notifications", async () => {
  const previous = process.env.ACP_TEST_SECRET;
  process.env.ACP_TEST_SECRET = "secret-value";
  try {
    const transport = peer(server + `
let value;
function handle(m) {
  if (m.method === "notify") value = m.params;
  if (m.method === "get") send({jsonrpc:"2.0", id:m.id, result:{value, secret:process.env.ACP_TEST_SECRET || null, home:process.env.HOME || null, explicit:process.env.ACP_EXPLICIT}});
}`, { env: { ACP_EXPLICIT: "yes" } });
    await transport.notify("notify", "written");
    expect(await transport.request("get", {})).toEqual({ value: "written", secret: null, home: null, explicit: "yes" });
  } finally {
    if (previous === undefined) delete process.env.ACP_TEST_SECRET;
    else process.env.ACP_TEST_SECRET = previous;
  }
});

test("rejects malformed input and pending requests without exposing raw data", async () => {
  const transport = peer(`process.stdin.once("data", () => process.stdout.write("secret-invalid-json\\n"));`);
  const error = await transport.request("go", {}).catch((value) => value);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).not.toContain("secret-invalid-json");
});

test("reports process loss and request timeouts, and closes an uncooperative process", async () => {
  const dead = peer(`process.stdin.once("data", () => process.exit(4));`);
  await expect(dead.request("go", {})).rejects.toThrow();
  const hung = peer(`process.on("SIGTERM", () => {}); process.stdin.resume();`);
  await expect(hung.request("go", {}, { timeoutMs: 30 })).rejects.toThrow();
  await hung.close();
  await expect(hung.notify("after", {})).rejects.toThrow();
});

test("bounds blocked writes and reaps a process that ignores EOF and SIGTERM", async () => {
  const transport = peer(server + `
process.on("SIGTERM", () => {});
setInterval(() => {}, 2147483647);
function handle(m) {
  if (m.method === "ready") {
    send({jsonrpc:"2.0",id:m.id,result:process.pid});
    process.stdin.pause();
  }
}`, { command: "node", requestTimeoutMs: 500, shutdownTimeoutMs: 100 });
  const pid = await transport.request("ready", {});
  // Fill the pipe, rather than assuming a single frame exceeds the host's
  // pipe buffer. Use Node for its actual stdin pause on Windows.
  const data = "x".repeat(900000);
  const writes = Array.from({ length: 8 }, () => transport.notify("blocked", { data }));
  await expect(Promise.all(writes)).rejects.toThrow(/ACP write timed out/);
  await transport.close();
  expect(() => process.kill(pid, 0)).toThrow();
});

test("preserves reverse error codes and rejects oversized or truncated frames", async () => {
  const transport = peer(server + `
function handle(m) {
  if (m.method === "start") send({jsonrpc:"2.0",id:7,method:"reverse"});
  else if (m.id === 7) send({jsonrpc:"2.0",method:"got",params:m.error.code});
}`, { onRequest: () => { const error = new Error("private"); error.code = -32042; throw error; }, onNotification: (method, value) => done(value) });
  let done;
  const received = new Promise((resolve) => { done = resolve; });
  await transport.notify("start", {});
  expect(await received).toBe(-32042);
  const tooLarge = peer(`process.stdin.once("data", () => process.stdout.write("a".repeat(1048577)));`);
  await expect(tooLarge.request("start", {})).rejects.toThrow(/limit/i);
  const truncated = peer(`process.stdin.once("data", () => process.stdout.write("{", () => process.exit(0)));`);
  await expect(truncated.request("start", {})).rejects.toThrow(/incomplete/i);
});

test("reports a missing executable", async () => {
  const transport = openStdio({ command: "/nonexistent/acp-test-executable", args: [], shutdownTimeoutMs: 100 });
  peers.add(transport);
  await expect(transport.request("go", {})).rejects.toThrow(/spawn|executable/i);
});

test("rejects ambiguous request and response frames instead of dispatching them", async () => {
  const notifications = [];
  const transport = peer(`process.stdin.once("data", () => process.stdout.write(JSON.stringify({
    jsonrpc:"2.0", method:"note", result:"not-a-notification"
  }) + "\\n"));`, { onNotification: (...args) => notifications.push(args) });
  await expect(transport.request("go", {})).rejects.toThrow(/malformed/i);
  expect(notifications).toEqual([]);
});

test("never exposes errors thrown by notification handlers", async () => {
  const transport = peer(`process.stdin.once("data", () => process.stdout.write(JSON.stringify({
    jsonrpc:"2.0", method:"note"
  }) + "\\n"));`, { onNotification: () => { throw new Error("ACP secret-callback-data"); } });
  const error = await transport.request("go", {}).catch((value) => value);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).not.toContain("secret-callback-data");
});

test("rejects response frames with a non-string method", async () => {
  const transport = peer(server + `
function handle(m) {
  send({jsonrpc:"2.0",id:m.id,result:"incorrect",method:42});
}`);
  await expect(transport.request("go", {})).rejects.toThrow(/malformed/i);
});
