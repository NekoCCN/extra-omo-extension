import { createHash } from "node:crypto";

const nativeHashes = new Map([
  ["5.1.164", "fa48909121d06a8591ee012f85f6aaae8d15df97db52b5e56bdde1ce229f1dc7"],
  ["5.1.108", "7bae83f67e3c139cf74486ffbc3b291528628c08a67b9e8ffa3684b2f15de242"],
]);

// Inlined into the staged bundle; must not close over adapter module bindings.
function memoryGate(api) {
  const key = Symbol.for("extra-omo-extension.session-memory.v1");
  // ExtensionRunner shares its manager across extensions, not across hosts.
  const controls = globalThis[key] ??= new WeakMap();
  const marker = "extra-omo-extension.session-memory.v1";
  const sessions = new Map();
  const starts = [];
  const idOf = ctx => ctx?.sessionManager?.getSessionId?.();
  const allowed = id => sessions.get(id)?.paused === false;

  // A compacted branch can omit both switch entries. Fold append order, then
  // filter by message id, never by the position of a marker on the live branch.
  function history(sessionId) {
    return {
      initial: () => ({ paused: false, hidden: new Set() }),
      add(state, entry) {
        if (entry.type === "custom" && entry.customType === marker && entry.data?.sessionId === sessionId) {
          if (typeof entry.data.paused !== "boolean") throw new Error("Invalid memory pause record");
          state.paused = entry.data.paused;
        } else if (state.paused && entry.type === "message") {
          state.hidden.add(entry.id);
        }
        return state;
      },
    };
  }

  function memoryContext(ctx, state) {
    const manager = ctx.sessionManager;
    const view = Object.create(manager);
    for (const name of ["getBranch", "getEntries"]) {
      if (typeof manager[name] !== "function") continue;
      Object.defineProperty(view, name, { value: async (...args) => {
        const entries = await manager[name](...args);
        const { hidden } = await manager.reduceHistory(state.reducer);
        return hidden.size ? entries.filter(entry => !hidden.has(entry.id)) : entries;
      } });
    }
    return Object.create(ctx, { sessionManager: { value: view } });
  }

  async function start(event, ctx, pause) {
    const id = idOf(ctx);
    if (!id || id === "unknown-session") return;
    const manager = ctx.sessionManager;
    const reducer = history(id);
    const { paused } = await manager.reduceHistory(reducer);
    const state = { paused, reducer, manager };
    sessions.set(id, state);
    const initial = memoryContext(ctx, state);
    let pending = true, binding;
    async function bind() {
      for (const callback of starts) await callback(event, initial);
      pending = false;
    }
    async function control(action = "status") {
      if (controls.get(manager) !== control || sessions.get(id) !== state || idOf(ctx) !== id) {
        throw new Error("Stale memory session");
      }
      if (!["status", "on", "off"].includes(action)) throw new Error("Invalid memory action");
      if (action !== "status" && state.paused !== (action === "off")) {
        const next = action === "off";
        api.appendEntry(marker, { sessionId: id, paused: next });
        state.paused = next;
        if (next) pause(id, ctx);
      }
      if (action === "on" && pending) {
        binding ??= bind().finally(() => { binding = undefined; });
        await binding;
      }
      return { sessionId: id, paused: state.paused };
    }
    state.control = control;
    if (!paused) await bind();
    controls.set(manager, control);
  }

  function retire(ctx) {
    const id = idOf(ctx);
    const manager = ctx.sessionManager, state = sessions.get(id);
    if (state?.manager !== manager) return;
    if (controls.get(manager) === state.control) controls.delete(manager);
    sessions.delete(id);
  }

  const overrides = {
    on(name, callback, options) {
      if (name === "session_start") return starts.push(callback);
      if (name === "session_shutdown") return api.on(name, callback, options);
      return api.on(name, (event, ctx, ...args) => {
        const state = sessions.get(idOf(ctx));
        if (state && !state.paused) return callback(event, memoryContext(ctx, state), ...args);
      }, options);
    },
    registerTool(tool) {
      return api.registerTool({ ...tool, async execute(...args) {
        if (allowed(idOf(args[4]))) return tool.execute.apply(this, args);
        const message = "Session memory is paused or unavailable";
        return { isError: true, content: [{ type: "text", text: message }], details: { message, errorCode: "memory_paused" } };
      } });
    },
    registerCommand(name, command) {
      return api.registerCommand(name, { ...command, async handler(args, ctx) {
        if (!allowed(idOf(ctx))) throw new Error("Session memory is paused or unavailable");
        return command.handler.call(this, args, ctx);
      } });
    },
  };
  return {
    allowed,
    safetyApi: api,
    api: new Proxy(api, { get(target, name) {
      return Object.hasOwn(overrides, name) ? overrides[name] : Reflect.get(target, name, target);
    } }),
    attach(pause) {
      api.on("session_start", (event, ctx) => start(event, ctx, pause));
      api.on("session_shutdown", (_, ctx) => retire(ctx));
    },
  };
}

export function patchMemory(source, version) {
  const hash = createHash("sha256").update(source).digest("hex");
  version ??= [...nativeHashes].find(([, digest]) => digest === hash)?.[0];
  if (nativeHashes.get(version) !== hash) throw new Error("Unsupported native memory bundle");
  const is164 = version === "5.1.164";
  function replace(anchor, replacement) {
    const at = source.indexOf(anchor);
    if (at < 0 || at !== source.lastIndexOf(anchor)) throw new Error(`Ambiguous or missing memory anchor: ${anchor}`);
    source = source.slice(0, at) + replacement + source.slice(at + anchor.length);
  }
  const manager = is164 ? "FZ" : "uY", wrap = is164 ? "rre" : "Gee";
  const wiring = is164 ? "x=Zfe" : "S=zce";
  replace(`let u,f=new ${manager},p=${wrap}(a,f),m={}`,
    `let u,f=new ${manager},extraGate=(${memoryGate.toString()})(${wrap}(a,f)),p=extraGate.api,m={}`);
  replace(`${wiring}({sessions:o,loadConfig:t`, `${wiring}({allowed:extraGate.allowed,safetyApi:extraGate.safetyApi,sessions:o,loadConfig:t`);
  // Keep provenance warnings and end-of-tool safety checks active. The native
  // filesystem policy still sees an unbound identity while paused (deny).
  const safety = is164 ? "vue" : "ode";
  replace(`${safety}(t,n,{hostPrunesWalks:`, `${safety}(r.safetyApi,n,{hostPrunesWalks:`);
  // The same lookup serves RPC, timer, manual and shutdown paths.
  replace("s=t=>e.sessions.get(t)?.context;function l()", "s=t=>e.allowed(t)?e.sessions.get(t)?.context:void 0;function l()");
  // Reflection and Dream must never receive a raw journal path: even a launch
  // prepared before the first pause can read the file after private turns land.
  // 164 removed the fork route and both getters upstream.
  if (!is164) {
    replace("function u(){return l().parentContextTokens}function f(){return l().parentSessionFile}",
      "function u(){return void 0}function f(){return void 0}");
  }
  const flush = is164 ? "P" : "A";
  replace(`flushSkillsUsage:async(e,t)=>{t.aborted||await ${flush}(t)}`,
    `flushSkillsUsage:async(n,t)=>{t.aborted||!e.allowed(n)||await ${flush}(t)}`);
  replace("deliver:e=>s.accept(r,i,e),onWake:", "deliver:t=>e.resolveContext(r)===i?s.accept(r,i,t,()=>e.resolveContext(r)===i):Promise.resolve(),onWake:");
  // Pause invalidates outstanding accepts even if the same identity is
  // already enabled again when the ledger settles.
  const delivery = is164 ? "zoe" : "Ore";
  replace(`function ${delivery}(e){let t=new Map`, `function ${delivery}(e){let extraEpoch=new Map,t=new Map`);
  replace("accept:async function(i,d,c){try{await e.ledgerFor(d)",
    "accept:async function(i,d,c,live){let epoch=extraEpoch.get(i);try{await e.ledgerFor(d)");
  replace('delivery ledger mark skipped",{sessionId:i,error:e})}let u=',
    'delivery ledger mark skipped",{sessionId:i,error:e})}if(epoch!==extraEpoch.get(i)||!live())return;let u=');
  replace("onSessionShutdown:function(e){n.delete(e),r.delete(e);let o=t.get(e)",
    "onSessionShutdown:function(e){extraEpoch.set(e,Symbol());n.delete(e),r.delete(e);let o=t.get(e)");
  const evaluator = is164 ? "C" : "O", kibitzer = is164 ? "O" : "$";
  const shutdown = `registerShutdownEvaluator(e){${evaluator}.registerEvaluator(e)},clearStatus:u.clearStatus`;
  replace(shutdown, `pause(id,ctx){l.reset(id);${kibitzer}.current?.delivery.onSessionShutdown(id);u.clearStatus(ctx)},${shutdown}`);
  const tail = is164 ? "Xfe" : "qce";
  replace(`0===o.size&&$?.(),E?.()})}}}function ${tail}(e)`,
    `0===o.size&&$?.(),E?.()});extraGate.attach(${is164 ? "x" : "S"}.pause)}}}function ${tail}(e)`);
  return source;
}
