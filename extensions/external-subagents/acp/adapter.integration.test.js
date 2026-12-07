import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBridge } from "../runtime.js";

const server = `
let buffer = "";
const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += chunk;
  for (let i; (i = buffer.indexOf("\\n")) >= 0;) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (m.method === "initialize") send({jsonrpc:"2.0",id:m.id,result:{protocolVersion:1}});
    else if (m.method === "session/new") send({jsonrpc:"2.0",id:m.id,result:{sessionId:"s"}});
    else if (m.method === "session/prompt") {
      const text = m.params.prompt[0].text;
      send({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:text === "hang" ? "ready" : "answer:"+text}}}});
      if (text !== "hang") send({jsonrpc:"2.0",id:m.id,result:{stopReason:"end_turn"}});
    }
  }
});
`;

async function stage(root, prompt) {
  const adapter = join(root, "adapter.mjs");
  const manifest = join(root, "manifest.json");
  await writeFile(adapter, `
    import { defineAcpAdapter } from ${JSON.stringify(new URL("./adapter.js", import.meta.url).href)};
    export const { adapterVersion, open } = defineAcpAdapter({
      command:${JSON.stringify(process.execPath)}, args:["-e",${JSON.stringify(server)}],
      requestTimeoutMs:100, turnTimeoutMs:1000, shutdownTimeoutMs:50
    });
  `);
  await writeFile(manifest, JSON.stringify({version:1,roles:{"external-test":adapter}}));
  const bridge = createBridge({
    env:{OMO_EXTERNAL_SUBAGENTS_MANIFEST:manifest},
    agents:{"external-test":{}},
    config:() => ({agents:{"external-test":{}}}),
    native:{inProcess:() => ({}),process:() => ({})},
    resolve:() => ({}),
    toPlan:value => value,
  });
  return bridge.factories.inProcess({}).startStaged({
    taskId:"fixture",agentType:"external-test",model:"external-task/external-test",prompt,cwd:root,
  });
}

test("OMO bridge streams real ACP output and stores a completed follow-up", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-acp-integration-"));
  let child;
  try {
    const staged = await stage(root, "first");
    child = staged.child;
    const progress = [];
    child.subscribe(event => {
      if (event.type === "external_subagent_progress") progress.push(event.text);
    });
    expect(await staged.begin().outcome).toEqual({status:"completed",finalResponse:"answer:first"});
    await child.followUp("second");
    expect(await child.waitForOutcome()).toEqual({status:"completed",finalResponse:"answer:second"});
    expect(child.lastAssistantText()).toBe("answer:second");
    expect(progress).toEqual(["answer:first","answer:second"]);
  } finally {
    if (child) await child.dispose();
    await rm(root, {recursive:true,force:true});
  }
});

test("OMO bridge preserves actual ACP cancellation uncertainty", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-acp-integration-"));
  let child;
  try {
    const staged = await stage(root, "hang");
    child = staged.child;
    let receive;
    const ready = new Promise(resolve => { receive = resolve; });
    child.subscribe(event => {
      if (event.type === "external_subagent_progress" && event.text === "ready") receive();
    });
    const turn = staged.begin();
    await ready;
    await child.abort();
    expect(await turn.outcome).toEqual({status:"cancelled"});
    expect(child.externalCancellationNote()).toContain("not confirmed");
  } finally {
    if (child) await child.dispose();
    await rm(root, {recursive:true,force:true});
  }
});

test("a preset file is usable straight from the manifest with a bound role", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-acp-preset-integration-"));
  let child;
  try {
    // The preset's default command is the vendor CLI, so this case proves the
    // manifest wiring, not the vendor binary: it points the preset at the same
    // scripted peer through its documented env override.
    const peer = join(root, "peer.cjs");
    await writeFile(peer, server);
    const presetPath = fileURLToPath(new URL("../presets/codebuddy.mjs", import.meta.url));
    const manifest = join(root, "manifest.json");
    await writeFile(manifest, JSON.stringify({ version: 1, roles: { "external-preset": presetPath } }));
    process.env.OMO_ACP_PRESET_COMMAND = process.execPath;
    process.env.OMO_ACP_PRESET_ARGS = JSON.stringify([peer]);
    try {
      const bridge = createBridge({
        env: { OMO_EXTERNAL_SUBAGENTS_MANIFEST: manifest },
        agents: { "external-preset": {} },
        config: () => ({ agents: { "external-preset": {} } }),
        native: { inProcess: () => ({}), process: () => ({}) },
        resolve: () => ({}),
        toPlan: value => value,
      });
      const staged = await bridge.factories.inProcess({}).startStaged({
        taskId: "preset", agentType: "external-preset", model: "external-task/external-preset", prompt: "first", cwd: root,
      });
      child = staged.child;
      expect(await staged.begin().outcome).toEqual({ status: "completed", finalResponse: "answer:first" });
    } finally {
      delete process.env.OMO_ACP_PRESET_COMMAND;
      delete process.env.OMO_ACP_PRESET_ARGS;
    }
  } finally {
    if (child) await child.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
