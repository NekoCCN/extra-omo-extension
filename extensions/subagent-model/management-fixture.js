import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const management = new URL("./management.js", import.meta.url).href;
const command = new URL("../shared/command.js", import.meta.url).href;
const externalModels = new URL("../external-subagents/external-models.js", import.meta.url).href;
const extension = new URL("./index.js", import.meta.url).href;
const picker = new URL("./model-picker.js", import.meta.url).href;

export async function fixture(check, { agent = {}, category = {}, task, status = "available", oldRuntime = false,
  supportsReasoning = true, acpUnavailable = false, vendorDefault = false, rejectReasoning = null,
  extraRoles = {}, disabledBackends } = {}) {
  const root = await mkdtemp(join(tmpdir(), "role-management-"));
  try {
    const manifest = join(root, "manifest.json");
    const adapter = join(root, "adapter.mjs");
    const doctor = join(root, "doctor.cjs");
    await mkdir(join(root, ".omo"));
    await writeFile(join(root, ".omo", "omo.json"), JSON.stringify({
      agents: { "delivery-worker": agent }, categories: { restricted: category }, task,
    }));
    await writeFile(doctor, `const fs = require("node:fs");
      const cfg = JSON.parse(fs.readFileSync(process.env.HOME + "/.omo/omo.json", "utf8").replace(/^\\s*\\/\\/.*$/gm, ""));
      const custom = section => Object.entries(cfg["[native]"]?.[section] ?? {}).map(([name, route]) =>
        ({name, primary: route.model, status: route.model ? "available" : "unavailable"}));
      console.log(JSON.stringify({agents:[
      {name:"delivery-worker",primary:"native/model",status:${JSON.stringify(status)}},
      {name:"omo-native-code-reviewer",primary:"native/model",status:"available"},
      {name:"disabled-worker",primary:"native/model",status:"disabled"}, ...custom("agents")
    ],categories:[
      {name:"delivery-worker",primary:"native/category",status:"available"},
      {name:"built-in",primary:"native/category",status:"available"},
      {name:"deep-low",primary:"native/category",status:"available"},
      {name:"external-test",primary:"native/category",status:"available"},
      {name:"constructor",primary:"native/category",status:"available"},
      {name:"restricted",primary:"native/category",status:"available"},
      {name:"disabled-category",primary:"native/category",status:"disabled"}, ...custom("categories")
    ]}));`);
    await writeFile(adapter, `export const adapterVersion = 2;
      export const supportsModelOverride = true;
      export const supportsReasoningOverride = ${supportsReasoning};
      export async function probe({modelOverride, reasoningOverride, verify}) {
        if (verify) throw new Error("unexpected inference");
        if (${acpUnavailable}) return {status:"unavailable"};
        const selected = modelOverride ?? "default-model";
        const choices = selected === "model-one" ? [{id:"low",label:"Low effort"},{id:"medium",label:"Medium effort"}]
          : [{id:"high",label:"High effort"}];
        if (${vendorDefault}) choices.push({id:"default",label:"Default"});
        const advertised = choices.some(({id}) => id === reasoningOverride);
        const accepted = advertised && reasoningOverride !== ${JSON.stringify(rejectReasoning)};
        return {status:reasoningOverride && !accepted ? "unavailable" : "ready",verification:"not_run",
          model:{selected,match:"advertised",choices:[{id:"model-one"},{id:"default-model"}]},
          ...(supportsReasoningOverride ? {reasoning: {configured:reasoningOverride,
            selected:accepted ? reasoningOverride : choices[0].id,
            match:reasoningOverride == null ? "not_configured" : advertised ? "advertised" : "not_advertised",choices}} : {})};
      }`);
    const roles = { "external-test": adapter, ...Object.fromEntries(Object.keys(extraRoles).map((name) => [name, adapter])) };
    await writeFile(manifest, JSON.stringify({
      version: 1,
      roles,
      managedModels: { "external-test": "backend-override" },
      ...(disabledBackends ? { disabledBackends } : {}),
    }));
    const run = async (input) => {
      const code = `import {mock} from "bun:test";
        mock.module("@earendil-works/pi-ai", () => ({ getSupportedThinkingLevels: () => ["off", "high"] }));
        ${oldRuntime ? `
        const actual = await import(${JSON.stringify(externalModels)});
        const getBindings = actual.getExternalBindings;
        mock.module(${JSON.stringify(externalModels)}, () => ({...actual,
          getExternalBindings(ctx) {
            const {categoryBindings, ...bindings} = getBindings(ctx);
            return bindings;
          }
        }));` : ""}
        const {manageRoutes} = await import(${JSON.stringify(management)});
        import {machineCommand} from ${JSON.stringify(command)};
        const ctx = {cwd:process.env.HOME,mode:"rpc",hasUI:false,
          modelRegistry:{async getAvailable(){return [{provider:"native",id:"model"}]}},
          sessionEnv:{OMO_EXTERNAL_SUBAGENTS_MANIFEST:process.env.FIXTURE_MANIFEST},
          ui:{notify(message){console.log(JSON.stringify(JSON.parse(message.slice("OMO_EXT_V1 ".length))))}}};
        await machineCommand("--json " + process.argv[1], ctx, "subagent-model", input => manageRoutes(ctx, input));`;
      const { stdout } = await exec(process.execPath, ["-e", code, JSON.stringify(input)], {
        env: { ...process.env, HOME: root, OMO_EXT_OMO: doctor, FIXTURE_MANIFEST: manifest },
      });
      return JSON.parse(stdout);
    };
    const runTui = async (mode = "create") => {
      const code = `import {mock} from "bun:test";
        let step = 0, actions = 0, confirms = 0;
        const picked = [], menus = [], confirmations = [], routeActions = [], mode = ${JSON.stringify(mode)};
        mock.module(${JSON.stringify(picker)}, () => ({
          async pickList(ui, options) {
            step++;
            if (mode.startsWith("acp-") || mode === "external-disabled-view") {
              menus.push(options);
              if (step === 1) {
                if (mode === "external-disabled-view") {
                  return options.items.find(item => item.value?.kind === "external" && item.value?.name === "external-disabled")?.value;
                }
                return options.items.find(item =>
                  item.value?.name === "delivery-worker" && item.value.section === (mode === "acp-select" || mode === "acp-disabled-exclude" || mode === "acp-disabled-clear" ? "agents" : "categories")).value;
              }
              if (mode === "external-disabled-view") return undefined;
              if (step === 2) {
                const action = mode === "acp-clear-thinking" ? "clearThinking"
                  : mode === "acp-disabled-clear" ? "clear"
                  : mode === "acp-select" || mode === "acp-default-model" || mode === "acp-disabled-exclude" ? "select" : "thinking";
                return options.items.find(item => item.value === action)?.value;
              }
              if (mode === "acp-clear-after-failed-probe" && options.title.startsWith("ACP 绑定")) {
                return options.items.find(item => item.value === "clearThinking")?.value;
              }
              if (options.title.startsWith("选择 ACP 后端")) {
                if (mode === "acp-disabled-exclude") return undefined;
                return options.items[0].value;
              }
              if (options.title.startsWith("选择 ACP 模型")) {
                const model = mode === "acp-default-model" ? null : "model-one";
                return options.items.find(item => item.value === model)?.value;
              }
              if (options.title.startsWith("ACP Thinking")) {
                if (mode === "acp-cancel-thinking") return undefined;
                return options.items.find(item => item.value === (mode === "acp-vendor-default" ? "default" : "medium"))?.value;
              }
              return undefined;
            }
            if (mode === "edit-model") return step === 1
              ? options.items.find(item => item.value?.name === "delivery-worker").value : undefined;
            if (mode === "create-model" && step === 3) return "select";
            if (step === 4) return undefined;
            return options.items[0].value;
          },
          async pickModel(ui, models){picked.push(models); return undefined},
        async pickRouteAction(_ui, route, _details, hasAcpBackends){
            routeActions.push({ name: route.name, hasAcpBackends, hasBinding: Boolean(route.acpBinding) });
            return actions++ === 0 ? mode.startsWith("acp-") ? "acpBinding" : "model" : undefined;
          }
        }));
        const {default: register} = await import(${JSON.stringify(extension)});
        let handler; const notifications = [];
        register({on(){},registerCommand(name, command){handler = command.handler}});
        const ctx = {cwd:process.env.HOME,mode:"tui",hasUI:true,
          modelRegistry:{async getAvailable(){return [{provider:"z",id:"two"},{provider:"a",id:"one"}]}},
          sessionEnv:{OMO_EXTERNAL_SUBAGENTS_MANIFEST:process.env.FIXTURE_MANIFEST},
          ui:{async input(){return "Custom Review Fixture"},async editor(){return ""},
            async confirm(title, message){confirms++;confirmations.push({title,message});return true},
            notify(message,type){notifications.push({message,type})}}};
        await handler("",ctx);
        console.log(JSON.stringify({step,confirms,notifications,picked,menus,confirmations,routeActions}));`;
      const { stdout } = await exec(process.execPath, ["-e", code], {
        env: { ...process.env, HOME: root, OMO_EXT_OMO: doctor, FIXTURE_MANIFEST: manifest },
      });
      return JSON.parse(stdout);
    };
    await check({ run, runTui, manifest, config: join(root, ".omo", "omo.json") });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
