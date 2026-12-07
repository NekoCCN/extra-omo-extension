import { expect, test } from "bun:test";
import { defineAcpAdapter } from "./adapter.js";
import { classifyAcpError, withCleanupUncertainty, withRemoteCleanupUncertainty } from "./errors.js";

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

const SECRET = "SECRET-PEER-DATA-xyz-123";

function expectClassified(error, token, backend, stage) {
  expect(error).toBeInstanceOf(Error);
  expect(error.code).toBe(token);
  expect(error.message).toMatch(new RegExp(`^\\[${token}\\] backend=${backend} stage=${stage}: `));
  expect(error.message.length).toBeLessThanOrEqual(800);
  expect(error.message).not.toContain(SECRET);
  expect(error.message).not.toContain("SECRET-MODEL");
  expect(error.message).not.toContain("/login");
}

test("classify preserves cancellation and AbortError semantics", () => {
  const cancelled = classifyAcpError(Object.assign(new Error("ACP turn cancelled"), { code: "ACP_CANCELLED" }), { backend: "generic", stage: "prompt" });
  expect(cancelled.code).toBe("ACP_CANCELLED");
  expect(cancelled.message).toContain("[ACP_CANCELLED]");
  const unconfirmed = classifyAcpError(Object.assign(new Error("ACP cancellation unconfirmed; external effects may be uncertain"), { code: "ACP_CANCEL_UNCONFIRMED" }), { backend: "agy", stage: "prompt" });
  expect(unconfirmed.code).toBe("ACP_CANCEL_UNCONFIRMED");
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  expect(classifyAcpError(abort, { backend: "generic", stage: "prompt" })).toBe(abort);
});

test("classify maps -32000 to auth guidance without peer text", () => {
  const error = classifyAcpError(Object.assign(new Error("ACP request failed"), { code: -32000 }), { backend: "agy", stage: "session" });
  expectClassified(error, "ACP_AUTH_REQUIRED", "agy", "session");
  expect(error.message).toContain("external backend agy");
  expect(error.message).not.toContain("ACP request failed");
});

test("classify keeps unknown peer codes sanitized", () => {
  const error = classifyAcpError(Object.assign(new Error("ACP request failed"), { code: -32603 }), { backend: "codex", stage: "prompt" });
  expectClassified(error, "ACP_RPC_ERROR", "codex", "prompt");
  expect(error.peerCode).toBe(-32603);
  expect(error.message).not.toContain("-32603");
});

test("cleanup uncertainty preserves root code without claiming reaping", () => {
  const root = classifyAcpError(Object.assign(new Error("ACP request failed"), { code: -32603 }), { backend: "generic", stage: "session" });
  const noted = withCleanupUncertainty(root);
  expect(noted.code).toBe("ACP_RPC_ERROR");
  expect(noted.message).toContain("[ACP_RPC_ERROR]");
  expect(noted.message).toContain("reaping is uncertain");
  expect(noted.message).toContain("may not have completed");
});

test("remote cleanup uncertainty preserves root code and confirmed cancellation", () => {
  const root = classifyAcpError(Object.assign(new Error("ACP turn cancelled"), { code: "ACP_CANCELLED" }), { backend: "generic", stage: "prompt" });
  const noted = withRemoteCleanupUncertainty(root);
  expect(noted.code).toBe("ACP_CANCELLED");
  expect(noted.message).toContain("[ACP_CANCELLED]");
  expect(noted.message).toContain("Remote session cleanup is uncertain");
  expect(withRemoteCleanupUncertainty(noted).message).toBe(noted.message);
});

test("auth at initialize is ACP_AUTH_REQUIRED for external backend", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,error:{code:-32000,message:"SECRET-PEER-DATA-xyz-123"}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "agy", shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_AUTH_REQUIRED", "agy", "initialize");
  expect(error.message).toContain("external backend agy");
});

test("auth at session/new is ACP_AUTH_REQUIRED and leaks nothing", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,error:{code:-32000,message:"SECRET-PEER-DATA-xyz-123"}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "claude", shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_AUTH_REQUIRED", "claude", "session");
  expect(error.cause).toBeUndefined();
});

test("auth at options selection is ACP_AUTH_REQUIRED", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"a"}]}]}});
  else if (m.method === "session/set_config_option") send({jsonrpc:"2.0",id:m.id,error:{code:-32000,message:"SECRET-PEER-DATA-xyz-123"}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "codex", options: { model: "a" }, shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_AUTH_REQUIRED", "codex", "options");
});

test("auth at prompt after partial text rejects sanitized without success", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"PARTIAL-TEXT-XYZ"}}}});
    send({jsonrpc:"2.0",id:m.id,error:{code:-32000,message:"SECRET-PEER-DATA-xyz-123"}});
  } else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "agy", shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const emitted = [];
    const error = await instance.run({ prompt: "hi", emit: (event) => emitted.push(event.text) }).then(() => null, (value) => value);
    expectClassified(error, "ACP_AUTH_REQUIRED", "agy", "prompt");
    expect(emitted.join("")).toContain("PARTIAL-TEXT-XYZ");
    expect(error.message).not.toContain("PARTIAL-TEXT-XYZ");
    expect(error.message).not.toContain(SECRET);
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("unknown peer code at session stays sanitized as ACP_RPC_ERROR", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,error:{code:-32603,message:"SECRET-PEER-DATA-xyz-123"}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "generic", shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_RPC_ERROR", "generic", "session");
  expect(error.peerCode).toBe(-32603);
});

test("transport loss is classified and root is preserved", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") process.exit(4);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_TRANSPORT_LOST", "generic", "session");
  expect(error.message).not.toContain("Unable to reap");
});

test("request timeout at initialize is ACP_REQUEST_TIMEOUT", async () => {
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", `process.stdin.resume();`], requestTimeoutMs: 100, shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_REQUEST_TIMEOUT", "generic", "initialize");
});

test("protocol mismatch is distinguished with version wording", async () => {
  const code = server + `function handle(m) { send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}}); }`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_PROTOCOL_MISMATCH", "generic", "initialize");
  expect(error.message).toMatch(/version/i);
});

test("option rejection does not echo the configured value", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:"known"}]}]}});
  else process.exit(8);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50, options: { model: "SECRET-MODEL-VALUE" } });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expect(error?.code).toBe("ACP_OPTION_REJECTED");
  expect(error?.message).toContain("[ACP_OPTION_REJECTED]");
  expect(error?.message).toMatch(/option/i);
  expect(error?.message).not.toContain("SECRET-MODEL-VALUE");
});

test("non-success stop reason and empty output are distinguished", async () => {
  const failedCode = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") send({jsonrpc:"2.0",id:m.id,result:{stopReason:"max_tokens"}});
}`;
  const failedInstance = await defineAcpAdapter({ command: process.execPath, args: ["-e", failedCode], shutdownTimeoutMs: 50 }).open({ cwd: process.cwd() });
  const failed = await failedInstance.run({ prompt: "hi" }).then(() => null, (value) => value);
  expect(failed?.code).toBe("ACP_TURN_FAILED");
  await failedInstance.dispose().catch(() => {});

  const emptyCode = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
}`;
  const emptyInstance = await defineAcpAdapter({ command: process.execPath, args: ["-e", emptyCode], shutdownTimeoutMs: 50 }).open({ cwd: process.cwd() });
  const empty = await emptyInstance.run({ prompt: "hi" }).then(() => null, (value) => value);
  expect(empty?.code).toBe("ACP_EMPTY_OUTPUT");
  await emptyInstance.dispose().catch(() => {});
});

test("invalid session response is ACP_INVALID_OUTPUT", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:""}});
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expect(error?.code).toBe("ACP_INVALID_OUTPUT");
});

test("different selected model fails open without echoing either value", async () => {
  const configured = "configured-SECRET-MODEL-value";
  const selected = "selected-SECRET-MODEL-value";
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",currentValue:${JSON.stringify(selected)},options:[{value:${JSON.stringify(configured)}},{value:${JSON.stringify(selected)}}]}]}});
  else if (m.method === "session/set_config_option") send({jsonrpc:"2.0",id:m.id,result:{configOptions:[{id:"model",type:"select",currentValue:${JSON.stringify(selected)},options:[{value:${JSON.stringify(configured)}},{value:${JSON.stringify(selected)}}]}]}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50, options: { model: configured } });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expect(error?.code).toBe("ACP_MODEL_MISMATCH");
  expect(error?.message).toContain("[ACP_MODEL_MISMATCH]");
  expect(error?.message).toContain("backend=generic");
  expect(error?.message).toContain("stage=options");
  expect(error?.message).not.toContain(configured);
  expect(error?.message).not.toContain(selected);
});

test("model flip on a subsequent option change also fails open", async () => {
  const configured = "configured-SECRET-MODEL-value";
  const selected = "selected-SECRET-MODEL-value";
  const modelOpts = `[{id:"model",type:"select",currentValue:${JSON.stringify(configured)},options:[{value:${JSON.stringify(configured)}},{value:${JSON.stringify(selected)}}]},{id:"effort",type:"select",currentValue:"high",options:[{value:"high"}]}]`;
  const flippedOpts = `[{id:"model",type:"select",currentValue:${JSON.stringify(selected)},options:[{value:${JSON.stringify(configured)}},{value:${JSON.stringify(selected)}}]},{id:"effort",type:"select",currentValue:"high",options:[{value:"high"}]}]`;
  const code = server + `
let step = 0;
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:${modelOpts}}});
  else if (m.method === "session/set_config_option") {
    step++;
    send({jsonrpc:"2.0",id:m.id,result:{configOptions: step === 1 ? ${modelOpts} : ${flippedOpts}}});
  } else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50, options: { model: configured, effort: "high" } });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expect(error?.code).toBe("ACP_MODEL_MISMATCH");
  expect(error?.message).not.toContain(configured);
  expect(error?.message).not.toContain(selected);
});

test("peers without currentValue run real tasks but health never verifies", async () => {
  const configured = "model-without-current";
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s",configOptions:[{id:"model",type:"select",options:[{value:${JSON.stringify(configured)}}]}]}});
  else if (m.method === "session/set_config_option") send({jsonrpc:"2.0",id:m.id,result:{configOptions:[{id:"model",type:"select",options:[{value:${JSON.stringify(configured)}}]}]}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
  } else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50, options: { model: configured } });
  const instance = await adapter.open({ cwd: process.cwd() });
  expect(await instance.run({ prompt: "hi" })).toBe("answer");
  await instance.dispose();
  const idle = await adapter.probe({ cwd: process.cwd() });
  expect(idle.status).toBe("unavailable");
  expect(idle.verification).toBe("not_run");
  expect(idle.model.selected).toBeNull();
  const checked = await adapter.probe({ cwd: process.cwd(), verify: true });
  expect(checked.status).toBe("unavailable");
  expect(checked.verification).toBe("not_run");
});

test("spawn failure is ACP_START_FAILED without leaking the path", async () => {
  const adapter = defineAcpAdapter({ command: "/nonexistent/acp-test-executable", shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expect(error?.code).toBe("ACP_START_FAILED");
  expect(error?.message).toContain("[ACP_START_FAILED] backend=generic stage=initialize:");
  expect(error?.message).not.toContain("/nonexistent");
});

test("malformed peer frame is ACP_PROTOCOL_ERROR without echoing bytes", async () => {
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", `process.stdin.once("data", () => process.stdout.write("SECRET-PEER-DATA-xyz-123\\n"))`], shutdownTimeoutMs: 50 });
  const error = await adapter.open({ cwd: process.cwd() }).then(() => null, (value) => value);
  expectClassified(error, "ACP_PROTOCOL_ERROR", "generic", "initialize");
});

test("v2 attributed idle error -32000 after prefix is ACP_AUTH_REQUIRED", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"PREFIX-XYZ"}]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"error",background:[],error:{code:-32000,message:"SECRET-PEER-DATA-xyz-123",data:{secret:"SECRET-PEER-DATA-xyz-123"}}}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "agy", protocolVersion: 2, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const emitted = [];
    const error = await instance.run({ prompt: "hi", emit: (event) => emitted.push(event.text) }).then(() => null, (value) => value);
    expectClassified(error, "ACP_AUTH_REQUIRED", "agy", "prompt");
    expect(emitted.join("")).toContain("PREFIX-XYZ");
    expect(error.message).not.toContain("PREFIX-XYZ");
    expect(error.cause).toBeUndefined();
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("v2 attributed idle error with unknown code stays sanitized as ACP_RPC_ERROR", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"PREFIX-XYZ"}]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"error",background:[],error:{code:-32603,message:"SECRET-PEER-DATA-xyz-123"}}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const error = await instance.run({ prompt: "hi", emit: () => {} }).then(() => null, (value) => value);
    expectClassified(error, "ACP_RPC_ERROR", "generic", "prompt");
    expect(error.peerCode).toBe(-32603);
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("v2 unattributed idle error is not accepted as auth failure", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"state_update",state:"running",background:[]},
      {sessionUpdate:"state_update",state:"idle",stopReason:"error",background:[],error:{code:-32000,message:"SECRET-PEER-DATA-xyz-123"}}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
  } else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const error = await instance.run({ prompt: "hi", emit: () => {} }).then(() => null, (value) => value);
    expect(error?.code).toBe("ACP_ATTRIBUTION_UNSUPPORTED");
    expect(error?.message).not.toContain(SECRET);
    expect(error?.code).not.toBe("ACP_AUTH_REQUIRED");
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("v1 unallowlisted stop reason stays ACP_TURN_FAILED", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") send({jsonrpc:"2.0",id:m.id,result:{stopReason:"some_future_reason"}});
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const error = await instance.run({ prompt: "hi" }).then(() => null, (value) => value);
    expect(error?.code).toBe("ACP_TURN_FAILED");
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("v2 dead child after running is ACP_TRANSPORT_LOST without a final answer", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",id:m.id,result:{messageId:"u"}});
    for (const update of [
      {sessionUpdate:"user_message",messageId:"u"},
      {sessionUpdate:"state_update",state:"running",background:[]}
    ]) send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}});
    setTimeout(() => process.exit(4), 20);
  } else if (m.method === "session/cancel") process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, requestTimeoutMs: 1000, turnTimeoutMs: 2000, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const emitted = [];
    const value = await instance.run({ prompt: "hi", emit: (event) => emitted.push(event.text) }).then((text) => ({ text }), (error) => ({ error }));
    expect(value.error).toBeInstanceOf(Error);
    expect(value.text).toBeUndefined();
    expectClassified(value.error, "ACP_TRANSPORT_LOST", "generic", "prompt");
    expect(value.error.code).not.toBe("ACP_CANCEL_UNCONFIRMED");
    expect(value.error.code).not.toBe("ACP_TURN_TIMEOUT");
    expect(emitted.join("")).toBe("");
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("turn timeout with unconfirmed cancel keeps UNCONFIRMED and names the timeout", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/cancel") process.stdout.write("");
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], requestTimeoutMs: 100, turnTimeoutMs: 150, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const error = await instance.run({ prompt: "hi" }).then(() => null, (value) => value);
    expect(error?.code).toBe("ACP_CANCEL_UNCONFIRMED");
    expect(error?.message).toContain("[ACP_CANCEL_UNCONFIRMED]");
    expect(error?.message).toMatch(/timed out/i);
    expect(error?.message).toMatch(/unconfirmed/i);
    expect(error?.message).toContain("may be uncertain");
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("clean EOF after a valid v2 terminal still returns the answer", async () => {
  const code = server + `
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
    setTimeout(() => process.exit(0), 20);
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, turnTimeoutMs: 2000, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    expect(await instance.run({ prompt: "hi" })).toBe("answer");
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("v2 batched invalid update plus valid idle never succeeds", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:2}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    const frames = [
      {jsonrpc:"2.0",id:m.id,result:{messageId:"u"}},
      {jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"user_message",messageId:"u"}}},
      {jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"running",background:[]}}},
      {jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message",messageId:"a",content:[{type:"text",text:"foreground"}]}}},
      {jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message",content:[{type:"text",text:"invalid identity"}]}}},
      {jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"state_update",state:"idle",stopReason:"end_turn",background:[]}}}
    ];
    process.stdout.write(frames.map((frame) => JSON.stringify(frame)).join("\\n") + "\\n");
  } else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], protocolVersion: 2, turnTimeoutMs: 2000, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    const value = await instance.run({ prompt: "hi", emit: () => {} }).then((text) => ({ text }), (error) => ({ error }));
    expect(value.error).toBeInstanceOf(Error);
    expect(value.text).toBeUndefined();
    expect(value.error.code).toBe("ACP_PROTOCOL_ERROR");
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("clean EOF immediately after a valid v1 terminal response keeps the answer", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
  else if (m.method === "session/prompt") {
    send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"answer"}}}});
    send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
    setTimeout(() => process.exit(0), 20);
  }
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], turnTimeoutMs: 2000, shutdownTimeoutMs: 50 });
  const instance = await adapter.open({ cwd: process.cwd() });
  try {
    expect(await instance.run({ prompt: "hi" })).toBe("answer");
  } finally {
    await instance.dispose().catch(() => {});
  }
});

test("probe keeps legacy -32000 projection for health compatibility", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,error:{code:-32000,message:"SECRET-PEER-DATA-xyz-123"}});
  else process.exit(9);
}`;
  const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend: "agy", shutdownTimeoutMs: 50 });
  const result = await adapter.probe({ cwd: process.cwd() });
  expect(result.auth).toBe("required");
  expect(result.status).toBe("auth_required");
  expect(result.errorCode).toBe(-32000);
  expect(JSON.stringify(result)).not.toContain(SECRET);
});

test("preset backends keep their own identity in diagnostics instead of collapsing to generic", async () => {
  const code = server + `
function handle(m) {
  if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
  else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,error:{code:-32000,message:"auth"}});
}`;
  for (const backend of ["qoder", "codebuddy"]) {
    const adapter = defineAcpAdapter({ command: process.execPath, args: ["-e", code], backend, shutdownTimeoutMs: 50 });
    const result = await adapter.probe({ cwd: process.cwd() });
    expect(result.backend).toBe(backend);
    expect(result.status).toBe("auth_required");
    try {
      await adapter.open({ cwd: process.cwd(), signal: new AbortController().signal });
      throw new Error("expected open to fail");
    } catch (error) {
      expect(error.message).toContain(`backend=${backend}`);
      expect(error.message).not.toContain("backend=generic");
    }
  }
});

test("an unknown backend id is still refused before any process starts", () => {
  expect(() => defineAcpAdapter({ command: "true", backend: "mystery" })).toThrow(/Unsupported ACP backend/);
});
