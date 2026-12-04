// allow: SIZE_OK — lifecycle scenarios share one process harness and file report.
import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineAcpAdapter } from "./adapter.js";

const server = `
let buffer = "";
const events = [];
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf("\\n")) >= 0;) {
    const message = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    handle(message);
  }
});
process.stdin.on("end", () => { events.push("eof"); process.exit(0); });
process.on("exit", () => { require("fs").writeFileSync(OUT, JSON.stringify(events)); });
`;

async function report(out) {
  return JSON.parse(await readFile(out, "utf8"));
}

test.each([
  [{ error: { code: -32002, message: "not active" } }, false],
  [{ result: null }, true],
])("close receipt distinguishes already closed from invalid: %j", async (response, uncertain) => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/close") {
    events.push("close-request:s");
    send({jsonrpc:"2.0",id:m.id,...${JSON.stringify(response)}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  const error = await instance.dispose().then(() => null, (value) => value);
  if (uncertain) expect(error?.remoteCleanupUnconfirmed).toBe(true);
  else expect(error).toBeNull();
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("advertised v1 close runs the session/close handshake before transport EOF", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  expect(await instance.run({ prompt: "hi" })).toBe("answer");
  await instance.dispose();
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("v1 peer without close capability receives no session/close", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  expect(await instance.run({ prompt: "hi" })).toBe("answer");
  await instance.dispose();
  expect(await report(out)).toEqual(["eof"]);
});

test("matched v2 closes unconditionally without any advertised capability", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"answer"}]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  expect(await instance.run({ prompt: "hi" })).toBe("answer");
  await instance.dispose();
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("cancellation keeps its confirmation and closes the session once", async () => {
  const readyServer = createServer((socket) => socket.resume());
  readyServer.listen(0, "127.0.0.1");
  await once(readyServer, "listening");
  const connection = once(readyServer, "connection");
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"ready"}]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
    require("node:net").connect(${readyServer.address().port}, "127.0.0.1").end();
  } else if (m.method === "session/cancel") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"idle",stopReason:"cancelled",background:[]}}});
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, requestTimeoutMs: 200, turnTimeoutMs: 2000, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const controller = new AbortController();
    const result = instance.run({ prompt: "hi", signal: controller.signal, emit: () => {} }).then(() => null, (error) => error);
    await connection;
    controller.abort();
    const cancelled = await result;
    expect(cancelled?.code).toBe("ACP_CANCELLED");
    expect(cancelled?.message?.includes("Remote session cleanup is uncertain")).toBe(true);
    await expect(instance.dispose()).rejects.toThrow(/Remote session cleanup is uncertain/);
    expect(await report(out)).toEqual(["close-request:s", "eof"]);
  } finally {
    await new Promise((resolve, reject) => readyServer.close((error) => error ? reject(error) : resolve()));
  }
});

test("timeout-confirmed cancellation keeps ACP_TURN_TIMEOUT when protocol close is unconfirmed", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"ready"}]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/cancel") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"idle",stopReason:"cancelled",background:[]}}});
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, requestTimeoutMs: 200, turnTimeoutMs: 100, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  const timedOut = await instance.run({ prompt: "hi", emit: () => {} }).then(() => null, (error) => error);
  expect(timedOut?.code).toBe("ACP_TURN_TIMEOUT");
  expect(timedOut?.message).toContain("cancellation was confirmed");
  expect(timedOut?.message?.includes("Remote session cleanup is uncertain")).toBe(true);
  await expect(instance.dispose()).rejects.toThrow(/Remote session cleanup is uncertain/);
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("abort after delivered session/new ID closes exactly once", async () => {
  const readyServer = createServer((socket) => socket.resume());
  readyServer.listen(0, "127.0.0.1");
  await once(readyServer, "listening");
  const connection = once(readyServer, "connection");
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") {
    send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"known"}]}]}});
    setImmediate(() => require("node:net").connect(${readyServer.address().port}, "127.0.0.1").end());
  } else if (m.method === "session/set_config_option") {
    // Keep open pending so abort races only the session/new delivery.
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "known" }, shutdownTimeoutMs: 50 });
  try {
    const controller = new AbortController();
    const opened = adapter.open({ cwd: process.cwd(), signal: controller.signal }).then(() => null, (error) => error);
    await connection;
    controller.abort();
    expect((await opened)?.code).toBe("ACP_TRANSPORT_LOST");
    expect(await report(out)).toEqual(["close-request:s", "eof"]);
  } finally {
    await new Promise((resolve, reject) => readyServer.close((error) => error ? reject(error) : resolve()));
  }
});

test("post-allocation setup failure closes the allocated session", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"known"}]}]}});
  else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "unknown" }, shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (caught) => caught);
  expect(error?.code).toBe("ACP_OPTION_REJECTED");
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("abort during open closes the allocated session before EOF", async () => {
  const readyServer = createServer((socket) => socket.resume());
  readyServer.listen(0, "127.0.0.1");
  await once(readyServer, "listening");
  const connection = once(readyServer, "connection");
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"known"}]}]}});
  else if (m.method === "session/set_config_option") {
    require("node:net").connect(${readyServer.address().port}, "127.0.0.1").end();
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "known" }, shutdownTimeoutMs: 50 });
  try {
    const controller = new AbortController();
    const opened = adapter.open({ cwd: process.cwd(), signal: controller.signal }).then(() => null, (error) => error);
    await connection;
    controller.abort();
    expect((await opened)?.code).toBe("ACP_TRANSPORT_LOST");
    expect(await report(out)).toEqual(["close-request:s", "eof"]);
  } finally {
    await new Promise((resolve, reject) => readyServer.close((error) => error ? reject(error) : resolve()));
  }
});

test("absent close receipt still reaps and rejects dispose with sanitized cleanup error", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/close") events.push("close-request:" + m.params.sessionId);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], requestTimeoutMs: 100, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  const error = await instance.dispose().then(() => null, (caught) => caught);
  expect(error?.code).toBe("ACP_REQUEST_TIMEOUT");
  expect(error?.message?.startsWith("[ACP_REQUEST_TIMEOUT]")).toBe(true);
  expect(error?.message?.includes("Remote session cleanup is uncertain")).toBe(true);
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("secondary close failure keeps the turn root and attaches cleanup uncertainty", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") send({jsonrpc:"2.0",id:m.id,result:{stopReason:"cancelled"}});
  else if (m.method === "session/close") events.push("close-request:" + m.params.sessionId);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], requestTimeoutMs: 100, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  const error = await instance.run({ prompt: "hi" }).then(() => null, (caught) => caught);
  expect(error?.code).toBe("ACP_TURN_FAILED");
  expect(error?.message?.includes("Remote session cleanup is uncertain")).toBe(true);
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("rejected close receipt is sanitized and never leaks the peer message", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,error:{code:-32801,message:"LEAK-SENTINEL"}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  const error = await instance.dispose().then(() => null, (caught) => caught);
  expect(error?.code).toBe("ACP_RPC_ERROR");
  expect(error?.peerCode).toBe(-32801);
  expect(error?.message?.includes("Remote session cleanup is uncertain")).toBe(true);
  expect(error?.message?.includes("LEAK-SENTINEL")).toBe(false);
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("concurrent disposal closes the session exactly once", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  await Promise.all([instance.dispose(), instance.dispose()]);
  await instance.dispose();
  expect(await report(out)).toEqual(["close-request:s", "eof"]);
});

test("terminal answer followed by EOF is retained without falsely confirming a racing close", async () => {
  const out = join(await mkdtemp(join(tmpdir(), "acp-close-")), "events.json");
  const code = server + `
const OUT = ${JSON.stringify(out)};
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{close:{}}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
    process.exit(0);
  } else if (m.method === "session/close") {
    events.push("close-request:" + m.params.sessionId);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  expect(await instance.run({ prompt: "hi" })).toBe("answer");
  // The parent can observe the terminal reply before the child's EOF.
  // If disposal wins that scheduling race, the close request has no receipt.
  const cleanup = await instance.dispose().then(() => null, (error) => error);
  if (cleanup) {
    expect(cleanup.code).toBe("ACP_TRANSPORT_LOST");
    expect(cleanup.remoteCleanupUnconfirmed).toBe(true);
  }
  const events = await report(out);
  expect(events.filter((entry) => entry.startsWith("close-request"))).toEqual([]);
});
