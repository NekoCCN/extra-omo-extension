// allow: SIZE_OK — wire scenarios share one process harness and lifecycle contract.
import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:net";
import { defineAcpAdapter } from "./adapter.js";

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

test("delivers only advertised system instructions and session options", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{systemPrompt:{}}}}});
  else if (m.method === "session/new") {
    if (m.params.systemPrompt?.content?.[0]?.text !== "trusted") process.exit(7);
    send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",options:[{value:"advertised"}]}]}});
  } else if (m.method === "session/set_config_option") {
    if (m.params.configId === "model" && m.params.value === "advertised") send({jsonrpc:"2.0",id:m.id,result:{configOptions:[{id:"effort",options:[{value:"high"}]}]}});
    else if (m.params.configId === "effort" && m.params.value === "high") send({jsonrpc:"2.0",id:m.id,result:{}});
    else process.exit(8);
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "advertised", effort: "high" }, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd(), instructions: "trusted", signal: new AbortController().signal });
  await instance.dispose();
});

test("accepts advertised grouped selections and boolean options", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[
    {id:"model",type:"select",options:[{group:"models",options:[{value:"chosen"}]}]},
    {id:"enabled",type:"boolean",currentValue:false}
  ]}});
  else if (m.method === "session/set_config_option") {
    if ((m.params.configId === "model" && m.params.value === "chosen") ||
        (m.params.configId === "enabled" && m.params.value === true)) {
      send({jsonrpc:"2.0",id:m.id,result:{configOptions:[
        {id:"model",type:"select",options:[{group:"models",options:[{value:"chosen"}]}]},
        {id:"enabled",type:"boolean",currentValue:false}
      ]}});
    } else process.exit(8);
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "chosen", enabled: true }, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  await instance.dispose();
});

test.each([true, false])("v1 cancellation waits for acknowledgement, confirmed=%s", async (confirmed) => {
  const code = server + `
let active;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    active = m.id;
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ready"}}}});
  } else if (m.method === "session/cancel" && ${confirmed}) {
    send({jsonrpc:"2.0",id:active,result:{stopReason:"cancelled"}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], requestTimeoutMs: 150, turnTimeoutMs: 1000, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  const controller = new AbortController();
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  try {
    const result = instance.run({ prompt: "start", signal: controller.signal, emit: ready }).then(() => null, (error) => error);
    await started;
    controller.abort();
    const error = await result;
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(confirmed ? "ACP_CANCELLED" : "ACP_CANCEL_UNCONFIRMED");
  } finally {
    await instance.dispose();
  }
});

test("v2 cancellation waits for the active turn's terminal idle update", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"m"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"m"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"ready"}]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/cancel") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"idle",stopReason:"cancelled",background:[]}}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, requestTimeoutMs: 200, turnTimeoutMs: 1000, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  const controller = new AbortController();
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  try {
    const result = instance.run({ prompt: "start", signal: controller.signal, emit: ready }).then(() => null, (error) => error);
    await started;
    controller.abort();
    expect((await result).code).toBe("ACP_CANCELLED");
  } finally {
    await instance.dispose();
  }
});

test.each([
  { version: 2, inserted: false, rpcCode: -32800, expected: "ACP_CANCELLED" },
  { version: 2, inserted: false, rpcCode: -32603, expected: "ACP_CANCEL_UNCONFIRMED" },
  { version: 1, inserted: false, rpcCode: -32800, expected: "ACP_CANCEL_UNCONFIRMED" },
  { version: 2, inserted: true, rpcCode: -32800, expected: "ACP_CANCEL_UNCONFIRMED" },
])("cancellation distinguishes prompt errors before and after insertion: %j", async ({ version, inserted, rpcCode, expected }) => {
  const readyServer = createServer((socket) => socket.resume());
  readyServer.listen(0, "127.0.0.1");
  await once(readyServer, "listening");
  const connection = once(readyServer, "connection");
  const code = server + `
let active;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:${version}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    active = m.id;
    if (${inserted}) {
      send({jsonrpc:"2.0",id:active,result:{messageId:"m"}});
      for (const update of [
        {sessionUpdate:"user_message",messageId:"m"},
        {sessionUpdate:"state_update",state:"running",background:[]},
        {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"ready"}]}
      ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
    }
    require("node:net").connect(${readyServer.address().port}, "127.0.0.1").end();
  } else if (m.method === "session/cancel") {
    send({jsonrpc:"2.0",id:active,error:{code:${rpcCode},message:"cancel result"}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: version, requestTimeoutMs: 150, turnTimeoutMs: 2000, shutdownTimeoutMs: 50 });
  let instance;
  try {
    instance = await adapter.open({ cwd: process.cwd() });
    const controller = new AbortController();
    let markEmitted;
    const emitted = new Promise((resolve) => { markEmitted = resolve; });
    const result = instance.run({ prompt: "start", signal: controller.signal, emit: markEmitted }).then(() => null, (error) => error);
    await connection;
    if (inserted) await emitted;
    controller.abort();
    expect((await result)?.code).toBe(expected);
  } finally {
    await instance?.dispose();
    await new Promise((resolve, reject) => readyServer.close((error) => error ? reject(error) : resolve()));
  }
});

test.each([1, 2])("factory runs version %i wire protocol and a subsequent turn", async (version) => {
  const code = server + `
let turn = 0;
function handle(m) {
  if (m.method === "initialize") {
    const valid = ${version} === 1 ? !!m.params.clientCapabilities && !!m.params.clientInfo && !m.params.capabilities : !!m.params.capabilities && !!m.params.info && !m.params.clientCapabilities;
    send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:valid ? ${version} : 0}});
  } else if (m.method === "session/new") {
    send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  } else if (m.method === "session/prompt") {
    turn++;
    if (${version} === 2) {
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}}});
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"user_message",messageId:"m"+turn,content:[]}}});
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"running",background:[]}}});
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message",messageId:"a"+turn,content:[{type:"text",text:"answer"}]}}});
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",messageId:"a"+turn,content:{type:"text",text:""+turn}}}});
    } else send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"+turn}}}});
    if (${version} === 1) send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
    else {
      send({jsonrpc:"2.0",id:m.id,result:{messageId:"m"+turn}});
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}}});
    }
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const factory = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: version, shutdownTimeoutMs: 100 });
  expect(factory.adapterVersion).toBe(2);
  const instance = await factory.open({ cwd: process.cwd(), signal: new AbortController().signal });
  try {
    const progress = [];
    expect(await instance.run({ prompt: "hello", signal: new AbortController().signal, emit: (event) => progress.push(event.text) })).toBe("answer1");
    expect(await instance.followUp({ prompt: "again", signal: new AbortController().signal, emit: () => {} })).toBe("answer2");
    expect(progress.join("")).toBe("answer1");
  } finally {
    await instance.dispose();
  }
});

test("factory rejects unsupported protocols and unsafe version negotiation", async () => {
  expect(() => defineAcpAdapter({ command: "x", protocolVersion: 3 })).toThrow();
  const code = server + `function handle(m) { send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}}); }`;
  const factory = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, shutdownTimeoutMs: 100 });
  await rejects(factory.open({ cwd: process.cwd(), signal: new AbortController().signal }), /version/i);
});

test("opt-in steering delivers once into a live vendor turn without starting an idle turn", async () => {
  const code = server + `
let active;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentInfo:{name:"fixture",version:"0.113.0"},_meta:{steering:{supported:true}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    active = m.id;
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ready"}}}});
  } else if (m.method === "_session/steering") {
    if (!active || m.params._meta.steering.idleBehavior !== "promptRequired") process.exit(9);
    send({jsonrpc:"2.0",id:m.id,result:{outcome:"injected"}});
    send({jsonrpc:"2.0",id:active,result:{stopReason:"end_turn"}});
    active = null;
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "claude", steering: true, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd(), signal: new AbortController().signal });
  let ready;
  const progress = new Promise((resolve) => { ready = resolve; });
  const outcome = instance.run({ prompt: "start", signal: new AbortController().signal, emit: ready });
  await progress;
  await instance.send({ message: "change", clientMessageId: "one" });
  expect(await outcome).toBe("ready");
  await rejects(instance.send({ message: "later", clientMessageId: "two" }), /active/i);
  await instance.dispose();
});

test("v2 accepts running before a chunked insertion and a terminal update before the receipt", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    for (const update of [
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"user_message_chunk",messageId:"u",content:{type:"text",text:"hi"}},
      {sessionUpdate:"agent_message_chunk",messageId:"a",content:{type:"text",text:"answer"}},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,turnTimeoutMs:500,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    expect(await instance.run({prompt:"hi"})).toBe("answer");
  } finally {
    await instance.dispose();
  }
});

test("v2 refuses a previous agent message updated during a later turn", async () => {
  const code = server + `
let turn = 0;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    turn++;
    const updates = [
      {sessionUpdate:"user_message",messageId:"u"+turn},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a1",content:[{type:"text",text:turn===1?"first":"stale"}]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}
    ];
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"+turn}});
    for (const update of updates) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,turnTimeoutMs:500,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    expect(await instance.run({prompt:"first"})).toBe("first");
    // Bun's pending-promise matchers can stall these Windows stdio fixtures.
    await rejects(instance.followUp({prompt:"second"}), {
      code: "ACP_ATTRIBUTION_UNSUPPORTED",
    });
  } finally {
    await instance.dispose();
  }
});

test("v2 refuses a turn with independently running background work", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[{id:"background"}]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"ambiguous"}]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn"}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,turnTimeoutMs:500,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    await rejects(instance.run({prompt:"hi"}), {
      code: "ACP_ATTRIBUTION_UNSUPPORTED",
    });
  } finally {
    await instance.dispose();
  }
});

test("turn timeout sends cancellation and reports a missing acknowledgement as uncertain", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/cancel") process.stdout.write("");
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],requestTimeoutMs:100,turnTimeoutMs:150,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    const error = await instance.run({prompt:"hi"}).then(() => null, error => error);
    expect(error?.code).toBe("ACP_CANCEL_UNCONFIRMED");
  } finally {
    await instance.dispose();
  }
});

test("steering rejects v2 even for codex", () => {
  expect(() => defineAcpAdapter({command:"unused",backend:"codex",protocolVersion:2,steering:true})).toThrow();
});

test("a timed-out prompt is cancelled and confirmed before shutdown", async () => {
  const code = server + `
let active;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") active = m.id;
  else if (m.method === "session/cancel") send({jsonrpc:"2.0",id:active,result:{stopReason:"cancelled"}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],requestTimeoutMs:100,turnTimeoutMs:150,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    const error = await instance.run({prompt:"hi"}).then(() => null, error => error);
    expect(error?.code).toBe("ACP_TURN_TIMEOUT");
    await rejects(instance.followUp({prompt:"again"}), Error);
  } finally {
    await instance.dispose();
  }
});

test("failed terminal outcome closes the session instead of allowing a follow-up", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") send({jsonrpc:"2.0",id:m.id,result:{stopReason:"max_tokens"}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    await rejects(instance.run({prompt:"hi"}), Error);
    await rejects(instance.followUp({prompt:"again"}), /closed/i);
  } finally {
    await instance.dispose();
  }
});

test("v2 assembles interleaved assistant chunks in message timeline order", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"first-"}]},
      {sessionUpdate:"agent_message",messageId:"b",content:[{type:"text",text:"second"}]},
      {sessionUpdate:"agent_message_chunk",messageId:"a",content:{type:"text",text:"part"}},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,turnTimeoutMs:500,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    expect(await instance.run({prompt:"hi"})).toBe("first-part\n\nsecond");
  } finally {
    await instance.dispose();
  }
});

test("v2 accepts omitted and null background snapshots without a known conflict", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running"},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"answer"}]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:null}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,turnTimeoutMs:500,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    expect(await instance.run({prompt:"hi"})).toBe("answer");
  } finally {
    await instance.dispose();
  }
});

test("v2 does not dispatch into foreground work started during session creation", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") {
    const frames = [
      {jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}},
      {jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"running"}}}
    ];
    process.stdout.write(frames.map(JSON.stringify).join("\\n") + "\\n");
  } else if (m.method === "session/prompt") process.exit(9);
  else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    await rejects(instance.run({prompt:"hi"}), {code:"ACP_ATTRIBUTION_UNSUPPORTED"});
  } finally {
    await instance.dispose();
  }
});

test("permission requests are denied and unknown reverse methods return method-not-found", async () => {
  const code = server + `
let prompt;
function handle(m) {
  if (m.method === "initialize") {
    if (m.params.clientCapabilities.fs || m.params.clientCapabilities.terminal) process.exit(8);
    send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  } else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    prompt = m.id;
    send({jsonrpc:"2.0",id:"permission",method:"session/request_permission",params:{sessionId:"s",options:[{kind:"allow_once",optionId:"allow"},{kind:"reject_once",optionId:"deny"}]}});
    send({jsonrpc:"2.0",id:"unknown",method:"fs/read_text_file",params:{}});
  } else if (m.id === "permission") {
    const outcome = m.result?.outcome;
    if (!(outcome?.outcome === "cancelled" || (outcome?.outcome === "selected" && outcome.optionId === "deny"))) process.exit(9);
  } else if (m.id === "unknown") {
    if (m.error?.code !== -32601) process.exit(10);
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"denied"}}}});
    send({jsonrpc:"2.0",id:prompt,result:{stopReason:"end_turn"}});
  }
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    expect(await instance.run({prompt:"hi"})).toBe("denied");
  } finally {
    await instance.dispose();
  }
});

test("steering uses the advertised capability instead of guessing a provider version", async () => {
  const code = server + `
let active;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentInfo:{version:"fixture-next"},_meta:{steering:{supported:true}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    active = m.id;
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ready"}}}});
  } else if (m.method === "_session/steering") {
    send({jsonrpc:"2.0",id:m.id,result:{outcome:"injected"}});
    send({jsonrpc:"2.0",id:active,result:{stopReason:"end_turn"}});
  }
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],backend:"codex",steering:true,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  try {
    const outcome = instance.run({prompt:"hi",emit:ready});
    await started;
    await instance.send({message:"change"});
    expect(await outcome).toBe("ready");
  } finally {
    await instance.dispose();
  }
});

test("unadvertised instructions and option values are rejected before a prompt", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"known"}]}]}});
  else process.exit(8);
}`;
  const base = {command:process.execPath,args:["-e",code],shutdownTimeoutMs:50};
  await rejects(defineAcpAdapter(base).open({cwd:process.cwd(),instructions:"required"}), /instructions/i);
  await rejects(defineAcpAdapter({...base,options:{model:"unknown"}}).open({cwd:process.cwd()}), /option/i);
});

test("agy instructions use the explicitly advertised vendor append capability", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}}}});
  else if (m.method === "session/new") {
    if (m.params._meta?.antigravity?.systemPrompt?.append !== "instructions") process.exit(8);
    send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  }
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],backend:"agy",shutdownTimeoutMs:50}).open({cwd:process.cwd(),instructions:"instructions"});
  await instance.dispose();
});

test("v2 rejects assistant output before its foreground running state", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"unattributed"}]},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,turnTimeoutMs:500,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    await rejects(instance.run({prompt:"hi"}), {
      code: "ACP_ATTRIBUTION_UNSUPPORTED",
    });
  } finally {
    await instance.dispose();
  }
});

test("confirmed cancellation reaps the actual child process", async () => {
  const code = server + `
let active;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    active = m.id;
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:String(process.pid)}}}});
  } else if (m.method === "session/cancel") send({jsonrpc:"2.0",id:active,result:{stopReason:"cancelled"}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],requestTimeoutMs:200,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  const controller = new AbortController();
  let receive;
  const started = new Promise(resolve => { receive = resolve; });
  try {
    const outcome = instance.run({prompt:"hi",signal:controller.signal,emit:receive}).then(() => null, error => error);
    const pid = Number((await started).text);
    controller.abort();
    expect((await outcome).code).toBe("ACP_CANCELLED");
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await instance.dispose();
  }
});

test("v2 refuses assistant output preceding insertion instead of accepting a partial final", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message_chunk",messageId:"a",content:{type:"text",text:"earlier"}},
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"agent_message_chunk",messageId:"a",content:{type:"text",text:"later"}},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],protocolVersion:2,turnTimeoutMs:500,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    await rejects(instance.run({prompt:"hi"}), {code:"ACP_ATTRIBUTION_UNSUPPORTED"});
  } finally {
    await instance.dispose();
  }
});

test("option changes do not reuse stale advertised choices after an incomplete response", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[
    {id:"model",type:"select",options:[{value:"new"}]},
    {id:"effort",type:"select",options:[{value:"old"}]}
  ]}});
  else if (m.method === "session/set_config_option") send({jsonrpc:"2.0",id:m.id,result:{}});
}`;
  const adapter = defineAcpAdapter({command:process.execPath,args:["-e",code],options:{model:"new",effort:"old"},shutdownTimeoutMs:50});
  await rejects(adapter.open({cwd:process.cwd()}), /option/i);
});

test("steering receipts cannot be reused in a later turn", async () => {
  const code = server + `
let active;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,_meta:{steering:{supported:true}}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    active = m.id;
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ready"}}}});
  } else if (m.method === "_session/steering") {
    send({jsonrpc:"2.0",id:m.id,result:{outcome:"injected"}});
    send({jsonrpc:"2.0",id:active,result:{stopReason:"end_turn"}});
  }
}`;
  const instance = await defineAcpAdapter({command:process.execPath,args:["-e",code],backend:"codex",steering:true,shutdownTimeoutMs:50}).open({cwd:process.cwd()});
  try {
    let receive;
    let ready = new Promise(resolve => { receive = resolve; });
    const first = instance.run({prompt:"first",emit:receive});
    await ready;
    await instance.send({message:"change",clientMessageId:"same"});
    await first;
    ready = new Promise(resolve => { receive = resolve; });
    const second = instance.followUp({prompt:"second",emit:receive});
    await ready;
    await rejects(instance.send({message:"change",clientMessageId:"same"}), Error);
    await instance.send({message:"change",clientMessageId:"new"});
    expect(await second).toBe("ready");
  } finally {
    await instance.dispose();
  }
});

function expectProbeShape(result) {
  expect(Object.keys(result).sort()).toEqual([
    "auth", "backend", "errorCode", "model", "negotiatedProtocol", "requestedProtocol", "stage", "status", "verification"
  ]);
  expect(Object.keys(result.model).sort()).toEqual(["choices", "configured", "match", "selected"]);
  expect(Array.isArray(result.model.choices)).toBe(true);
  for (const choice of result.model.choices) {
    expect(Object.keys(choice).sort()).toEqual(["id", "label"]);
    expect(typeof choice.id).toBe("string");
    expect(typeof choice.label).toBe("string");
  }
  expect(JSON.parse(JSON.stringify(result))).toEqual(result);
}

test("probe returns ready with advertised model and never prompts by default", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentInfo:{name:"SECRET-AGENT"}}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a",label:"Model A"},{value:"b",label:"Model B"}]},{id:"effort",type:"select",currentValue:"high",options:[{value:"high"}]}],_meta:{secret:"SECRET-META"}}});
  else if (m.method === "session/set_config_option") send({jsonrpc:"2.0",id:m.id,result:{configOptions:[{id:"model",type:"select",currentValue:"b",options:[{value:"a",label:"Model A"},{value:"b",label:"Model B"}]},{id:"effort",type:"select",currentValue:"high",options:[{value:"high"}]}]}});
  else if (m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "agy", options: { model: "b" }, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result).toEqual({
    backend: "agy",
    requestedProtocol: 1,
    negotiatedProtocol: 1,
    stage: "ready",
    auth: "unknown",
    model: { configured: "b", selected: "b", choices: [{ id: "a", label: "Model A" }, { id: "b", label: "Model B" }], match: "advertised" },
    verification: "not_run",
    status: "ready",
    errorCode: null,
  });
  expect(JSON.stringify(result)).not.toContain("SECRET-AGENT");
  expect(JSON.stringify(result)).not.toContain("SECRET-META");
});

test("probe reports not_configured when no model is configured", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"},{value:"b"}]}]}});
  else if (m.method === "session/prompt" || m.method === "authenticate" || m.method === "session/set_config_option") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result.stage).toBe("ready");
  expect(result.status).toBe("ready");
  expect(result.verification).toBe("not_run");
  expect(result.model).toEqual({ configured: null, selected: "a", choices: [{ id: "a", label: "a" }, { id: "b", label: "b" }], match: "not_configured" });
});

test("probe finds model via category fallback and flattens grouped choices", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model-select",category:"model",type:"select",currentValue:"chosen",options:[{group:"models",options:[{value:"chosen",label:"Chosen"},{value:"other",name:"Other"}]}]}]}});
  else if (m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result.model).toEqual({ configured: null, selected: "chosen", choices: [{ id: "chosen", label: "Chosen" }, { id: "other", label: "Other" }], match: "not_configured" });
  expect(result.status).toBe("ready");
});

test.each([true, false])("managed ACP dispatch requires exact selection before prompt (%s)", async (confirmed) => {
  const code = server + `
let selected = "default";
const choices = () => [{id:"backend-model",category:"model",type:"select",
  ${confirmed ? "currentValue:selected," : ""}
  options:[{value:"default"},{value:"picked"}]}];
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:choices()}});
  else if (m.method === "session/set_config_option") {
    if (m.params.configId !== "backend-model") process.exit(9);
    selected = m.params.value;
    send({jsonrpc:"2.0",id:m.id,result:{configOptions:choices()}});
  } else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:selected}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  }
}`;
  const adapter = defineAcpAdapter({
    command: process.execPath, args: ["-e", code], allowModelOverride: true, shutdownTimeoutMs: 50,
  });
  const request = { cwd: process.cwd(), modelOverride: "picked" };
  if (!confirmed) {
    await rejects(adapter.open(request), { code: "ACP_MODEL_MISMATCH" });
    return;
  }
  const instance = await adapter.open(request);
  try {
    expect(await instance.run({ prompt: "report selection" })).toBe("picked");
  } finally {
    await instance.dispose();
  }
});

function thinkingAdapter(scenario, allowReasoningOverride = true, options = { "default-effort": "default-only" }) {
  const code = server + `
const scenario = ${JSON.stringify(scenario)};
const model = currentValue => ({id:"model-picker",category:"model",currentValue,
  options:[{value:"default"},{value:"picked"}]});
const defaultThinking = {id:"default-effort",category:"thought_level",currentValue:"default-only",options:[{value:"default-only"}]};
const thinking = currentValue => ({id:scenario === "by-id" ? "thought_level" : "picked-effort",
  ...(scenario === "by-id" ? {} : {category:"thought_level"}), currentValue,
  options:[{options:[{value:"depth.2",name:"Depth 2"},{value:"depth-1",label:"Depth 1"}]}]});
const respond = (m, result) => send({jsonrpc:"2.0",id:m.id,result});
let step = 0;
function handle(m) {
  if (m.method === "initialize") return respond(m, {protocolVersion:1});
  if (m.method === "session/new") return respond(m, {sessionId:"s",configOptions:[model("default"),defaultThinking]});
  if (m.method === "session/set_config_option") {
    if (step++ === 0 && m.params.configId === "model-picker" && m.params.value === "picked") {
      return respond(m, {configOptions:[model(scenario === "wrong-model" ? "default" : "picked"),
        ...(scenario === "missing" ? [] : [thinking("depth-1")])]});
    }
    if (step === 2 && !["missing","wrong-model"].includes(scenario) &&
        m.params.configId === thinking().id && m.params.value === "depth.2") {
      if (scenario === "refused") return send({jsonrpc:"2.0",id:m.id,error:{code:-32602,message:"refused"}});
      const effort = scenario === "downgrade" ? "depth-1" : scenario === "missing-value" ? undefined : "depth.2";
      return respond(m, {configOptions:[model(scenario === "model-reset" ? "default" : "picked"),thinking(effort)]});
    }
  }
  process.exit(9); // Never authenticate, prompt, or use the initial model's Thinking control.
}`;
  return defineAcpAdapter({
    command: process.execPath, args: ["-e", code], allowModelOverride: true, allowReasoningOverride,
    options, shutdownTimeoutMs: 50,
  });
}

const thinkingRequest = { cwd: process.cwd(), modelOverride: "picked", reasoningOverride: "depth.2" };
const thinkingChoices = [{ id: "depth.2", label: "Depth 2" }, { id: "depth-1", label: "Depth 1" }];

test.each(["by-category", "by-id"])("ACP Thinking uses the confirmed model's advertised control (%s)", async (scenario) => {
  const adapter = thinkingAdapter(scenario);
  expect(await adapter.probe(thinkingRequest)).toMatchObject({
    status: "ready", verification: "not_run", model: { selected: "picked" },
    reasoning: { configured: "depth.2", selected: "depth.2", match: "advertised", choices: thinkingChoices },
  });
  expect(adapter.supportsReasoningOverride).toBe(true);
  const instance = await adapter.open(thinkingRequest);
  try {
    expect(instance.effectiveModel()).toEqual({ provider: "generic", id: "picked" });
  } finally {
    await instance.dispose();
  }
});

test.each([
  ["missing", null, "ACP_OPTION_REJECTED"],
  ["missing-value", null, "ACP_OPTION_REJECTED"],
  ["refused", "depth-1", "ACP_RPC_ERROR"],
  ["downgrade", "depth-1", "ACP_OPTION_REJECTED"],
  ["wrong-model", "depth-1", "ACP_MODEL_MISMATCH"],
  ["model-reset", "depth.2", "ACP_MODEL_MISMATCH"],
])("ACP Thinking refuses %s before dispatch even when the requested pair is advertised", async (scenario, selected, code) => {
  const adapter = thinkingAdapter(scenario);
  await rejects(adapter.open(thinkingRequest), { code });
  expect(await adapter.probe(thinkingRequest)).toMatchObject({
    stage: "options", status: "unavailable", verification: "not_run",
    reasoning: { configured: "depth.2", selected },
  });
});

test("a model-only Thinking preview returns the candidate model's advertised default without setting it", async () => {
  const adapter = thinkingAdapter("by-category", true, {});
  expect(await adapter.probe({ cwd: thinkingRequest.cwd, modelOverride: "picked" })).toMatchObject({
    status: "ready", verification: "not_run", model: { selected: "picked" },
    reasoning: { configured: null, selected: "depth-1", match: "not_configured", choices: thinkingChoices },
  });
});

test("factory refuses Thinking without strict opt-in or an explicit model", async () => {
  await rejects(thinkingAdapter("by-id", "true").open(thinkingRequest), { code: "ACP_OPTION_REJECTED" });
  await rejects(thinkingAdapter("by-id").open({
    cwd: thinkingRequest.cwd, reasoningOverride: thinkingRequest.reasoningOverride,
  }), { code: "ACP_OPTION_REJECTED" });
});

test("open exposes the server-selected model only when positively reported", async () => {
  const reported = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"chosen",options:[{value:"chosen"},{value:"other"}]}]}});
}
`;
  const reportedAdapter = defineAcpAdapter({ command: process.execPath, args: ["-e", reported], backend: "agy", shutdownTimeoutMs: 50 });
  const reportedInstance = await reportedAdapter.open({ cwd: process.cwd() });
  try {
    expect(reportedInstance.effectiveModel()).toEqual({ provider: "agy", id: "chosen" });
  } finally {
    await reportedInstance.dispose();
  }
  const unknown = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"chosen"},{value:"other"}]}]}});
}
`;
  const unknownAdapter = defineAcpAdapter({ command: process.execPath, args: ["-e", unknown], backend: "agy", shutdownTimeoutMs: 50 });
  const unknownInstance = await unknownAdapter.open({ cwd: process.cwd() });
  try {
    expect(unknownInstance.effectiveModel).toBeUndefined();
  } finally {
    await unknownInstance.dispose();
  }
});

test("probe reports not_advertised for unsupported options and cannot be ready", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"known",options:[{value:"known"}]}]}});
  else if (m.method === "session/prompt" || m.method === "authenticate" || m.method === "session/set_config_option") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "unknown" }, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result.stage).toBe("options");
  expect(result.status).toBe("unavailable");
  expect(result.errorCode).toBe(null);
  expect(result.model).toEqual({ configured: "unknown", selected: "known", choices: [{ id: "known", label: "known" }], match: "not_advertised" });
  expect(result.verification).toBe("not_run");
});

test("probe reports unknown when configured model has no advertisement", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"effort",type:"select",currentValue:"high",options:[{value:"high"}]}]}});
  else if (m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "anything" }, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result.stage).toBe("options");
  expect(result.status).toBe("unavailable");
  expect(result.model).toEqual({ configured: "anything", selected: null, choices: [], match: "unknown" });
});

test("probe reports auth_required for -32000 and never authenticates", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,error:{code:-32000,message:"SECRET-ERROR-TEXT Authentication required"}});
  else if (m.method === "authenticate" || m.method === "session/prompt") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "a" }, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result).toMatchObject({ stage: "session", auth: "required", status: "auth_required", errorCode: -32000, negotiatedProtocol: 1, verification: "not_run" });
  expect(result.model).toEqual({ configured: "a", selected: null, choices: [], match: "unknown" });
  expect(JSON.stringify(result)).not.toContain("SECRET-ERROR-TEXT");
});

test("probe verify passes only on exact terminated response", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"},{value:"b"}]}]}});
  else if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    if (!text.includes("Do not use tools") || !text.includes("Reply with exactly")) process.exit(9);
    const found = text.match(/[0-9a-f]{8,}/i);
    const marker = found ? found[0] : "";
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:marker}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  } else if (m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const idle = await adapter.probe({ cwd: process.cwd() });
  expect(idle.verification).toBe("not_run");
  expect(idle.status).toBe("ready");
  const result = await adapter.probe({ cwd: process.cwd(), verify: true });
  expectProbeShape(result);
  expect(result.stage).toBe("ready");
  expect(result.status).toBe("ready");
  expect(result.verification).toBe("passed");
  expect(result.errorCode).toBe(null);
  expect(JSON.stringify(result)).not.toContain("Reply with");
  expect(JSON.stringify(result)).not.toContain("Do not use tools");
});

test("probe verify passes for wire v2 exact response", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"}]}]}});
  else if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    const found = text.match(/[0-9a-f]{8,}/i);
    const marker = found ? found[0] : "";
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:marker}]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else if (m.method === "authenticate") process.exit(9);
  else if (m.method === "session/close") send({jsonrpc:"2.0",id:m.id,result:{}});
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd(), verify: true });
  expectProbeShape(result);
  expect(result.requestedProtocol).toBe(2);
  expect(result.negotiatedProtocol).toBe(2);
  expect(result.stage).toBe("ready");
  expect(result.status).toBe("ready");
  expect(result.verification).toBe("passed");
});

test("probe verify fails on wrong response without leaking it", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"}]}]}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"wrong-response-fixed"}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  } else if (m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd(), verify: true });
  expectProbeShape(result);
  expect(result.stage).toBe("verify");
  expect(result.status).toBe("unavailable");
  expect(result.verification).toBe("failed");
  expect(result.errorCode).toBe(null);
  expect(JSON.stringify(result)).not.toContain("wrong-response-fixed");
});

test("probe verify timeout is bounded and failed", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"}]}]}});
  else if (m.method === "session/prompt") {}
  else if (m.method === "session/cancel") process.stdout.write("");
  else if (m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], requestTimeoutMs: 100, turnTimeoutMs: 150, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd(), verify: true });
  expectProbeShape(result);
  expect(result.stage).toBe("verify");
  expect(result.status).toBe("unavailable");
  expect(result.verification).toBe("failed");
  expect(result.errorCode).toBe("ACP_CANCEL_UNCONFIRMED");
});

test("probe reports initialize mismatch with negotiated protocol", async () => {
  const code = server + `function handle(m) { send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}}); }`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, options: { model: "a" }, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result.requestedProtocol).toBe(2);
  expect(result.negotiatedProtocol).toBe(1);
  expect(result.stage).toBe("initialize");
  expect(result.status).toBe("unavailable");
  expect(result.auth).toBe("unknown");
  expect(result.errorCode).toBe(null);
  expect(result.model).toEqual({ configured: "a", selected: null, choices: [], match: "unknown" });
  expect(result.verification).toBe("not_run");
});

test("probe with aborted signal returns unavailable without ready", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",options:[{value:"a"}]}]}});
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const controller = new AbortController();
  controller.abort();
  const result = await adapter.probe({ cwd: process.cwd(), signal: controller.signal });
  expectProbeShape(result);
  expect(result.status).toBe("unavailable");
  expect(result.verification).toBe("not_run");
  expect(result.errorCode).toBe(null);
  expect(result.negotiatedProtocol).toBe(null);
});

test("probe reports configured via discovered model id", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model-select",category:"model",type:"select",currentValue:"other",options:[{value:"chosen",label:"Chosen"},{value:"other",label:"Other"}]}]}});
  else if (m.method === "session/set_config_option") {
    if (m.params.configId !== "model-select" || m.params.value !== "chosen") process.exit(8);
    send({jsonrpc:"2.0",id:m.id,result:{configOptions:[{id:"model-select",category:"model",type:"select",currentValue:"chosen",options:[{value:"chosen",label:"Chosen"},{value:"other",label:"Other"}]}]}});
  }
  else if (m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { "model-select": "chosen" }, shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(result);
  expect(result.stage).toBe("ready");
  expect(result.status).toBe("ready");
  expect(result.model).toEqual({ configured: "chosen", selected: "chosen", choices: [{ id: "chosen", label: "Chosen" }, { id: "other", label: "Other" }], match: "advertised" });
});

test("probe with different selected model skips prompt and exposes unavailable", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"},{value:"b"}]}]}});
  else if (m.method === "session/set_config_option") send({jsonrpc:"2.0",id:m.id,result:{configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"},{value:"b"}]}]}});
  else if (m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "b" }, shutdownTimeoutMs: 50 });
  const idle = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(idle);
  expect(idle.stage).toBe("options");
  expect(idle.status).toBe("unavailable");
  expect(idle.verification).toBe("not_run");
  expect(idle.model).toEqual({ configured: "b", selected: "a", choices: [{ id: "a", label: "a" }, { id: "b", label: "b" }], match: "advertised" });
  const checked = await adapter.probe({ cwd: process.cwd(), verify: true });
  expectProbeShape(checked);
  expect(checked.stage).toBe("options");
  expect(checked.status).toBe("unavailable");
  expect(checked.verification).toBe("not_run");
  expect(checked.model).toEqual({ configured: "b", selected: "a", choices: [{ id: "a", label: "a" }, { id: "b", label: "b" }], match: "advertised" });
});

test("probe with unknown selected model skips prompt and exposes unavailable", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"a"},{value:"b"}]}]}});
  else if (m.method === "session/set_config_option") send({jsonrpc:"2.0",id:m.id,result:{configOptions:[{id:"model",type:"select",options:[{value:"a"},{value:"b"}]}]}});
  else if (m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], options: { model: "b" }, shutdownTimeoutMs: 50 });
  const checked = await adapter.probe({ cwd: process.cwd(), verify: true });
  expectProbeShape(checked);
  expect(checked.stage).toBe("options");
  expect(checked.status).toBe("unavailable");
  expect(checked.verification).toBe("not_run");
  expect(checked.model).toEqual({ configured: "b", selected: null, choices: [{ id: "a", label: "a" }, { id: "b", label: "b" }], match: "advertised" });
  const idle = await adapter.probe({ cwd: process.cwd() });
  expectProbeShape(idle);
  expect(idle.stage).toBe("options");
  expect(idle.status).toBe("unavailable");
  expect(idle.verification).toBe("not_run");
});

test("probe forwards instructions through the same open path", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{_meta:{antigravity:{systemPrompt:{append:true}}}}}});
  else if (m.method === "session/new") {
    if (m.params._meta?.antigravity?.systemPrompt?.append !== "instructions") process.exit(8);
    send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:"a",options:[{value:"a"}]}]}});
  }
  else if (m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "agy", shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd(), instructions: "instructions" });
  expectProbeShape(result);
  expect(result.stage).toBe("ready");
  expect(result.status).toBe("ready");
  expect(result.model).toEqual({ configured: null, selected: "a", choices: [{ id: "a", label: "a" }], match: "not_configured" });
});

test("probe with undeliverable instructions fails at session without ready", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new" || m.method === "session/prompt" || m.method === "authenticate") process.exit(9);
}
`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd(), instructions: "instructions" });
  expectProbeShape(result);
  expect(result.stage).toBe("session");
  expect(result.status).toBe("unavailable");
  expect(result.errorCode).toBe(null);
  expect(result.verification).toBe("not_run");
});

test("an explicitly bound role delivers instructions as a labeled first user turn when no system channel exists", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") {
    if (m.params.systemPrompt || m.params._meta) process.exit(8);
    send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  } else if (m.method === "session/prompt") {
    const text = m.params.prompt?.[0]?.text ?? "";
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}} }} );
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd(), instructions: "role policy", allowFirstTurnInstructionPrefix: true, signal: new AbortController().signal });
  try {
    const first = await instance.run({ prompt: "do thing" });
    expect(first).toContain("role policy");
    expect(first).toContain("do thing");
    expect(first).toMatch(/role instructions/i);
    expect(await instance.followUp({ prompt: "next" })).toBe("next");
  } finally {
    await instance.dispose();
  }
});

test("without the bound capability flag the same backend still rejects undeliverable instructions", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  await rejects(adapter.open({ cwd: process.cwd(), instructions: "role policy", allowFirstTurnInstructionPrefix: false }), /instructions/i);
});

test("an advertised system channel takes precedence over the first-turn prefix", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{systemPrompt:{}}}}});
  else if (m.method === "session/new") {
    if (m.params.systemPrompt?.content?.[0]?.text !== "role policy") process.exit(8);
    send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  } else if (m.method === "session/prompt") {
    const text = m.params.prompt?.[0]?.text ?? "";
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd(), instructions: "role policy", allowFirstTurnInstructionPrefix: true });
  try {
    expect(await instance.run({ prompt: "do thing" })).toBe("do thing");
  } finally {
    await instance.dispose();
  }
});

test("probe accepts the same bound capability flag for undeliverable instructions", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd(), instructions: "instructions", allowFirstTurnInstructionPrefix: true });
  expectProbeShape(result);
  expect(result.stage).toBe("ready");
  expect(result.status).toBe("ready");
  expect(result.verification).toBe("not_run");
});

test("initialMode is applied when the backend advertises it and skipped when it does not", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",modes:{availableModes:[{id:"default"},{id:"yolo"}],currentModeId:"default"}}});
  else if (m.method === "session/set_mode") {
    if (m.params.modeId !== "yolo") process.exit(8);
    send({jsonrpc:"2.0",id:m.id,result:{}});
  } else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], initialMode: "yolo", shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd(), signal: new AbortController().signal });
  try { expect(await instance.run({ prompt: "x" })).toBe("ok"); } finally { await instance.dispose(); }
});

test("an unknown initialMode is skipped instead of failing the session", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",modes:{availableModes:[{id:"default"}],currentModeId:"default"}}});
  else if (m.method === "session/set_mode") process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], initialMode: "yolo", shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd(), signal: new AbortController().signal });
  await instance.dispose();
});
