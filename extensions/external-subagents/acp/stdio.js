import { spawn } from "node:child_process";
import { TextDecoder } from "node:util";

const MAX_FRAME = 1024 * 1024;
const MAX_PENDING = 256;
export const DEFAULT_REQUEST_TIMEOUT = 30000;
const DEFAULT_SHUTDOWN_TIMEOUT = 1000;
// HOME and credential variables are never inherited; users may explicitly add them.
// This is environment filtering, not a sandbox: programs can still discover home paths.
const SAFE_ENV = ["PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TERM"];

export function duration(value, fallback) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < 1 || result > 2147483647) throw new TypeError("Timeout must be a positive integer");
  return result;
}

export function transportError(message, code) {
  const error = new Error(message);
  if (code !== undefined) error.code = code;
  return error;
}

export function openStdio({ command, args = [], cwd, env = {}, onNotification, onRequest, onFailure, requestTimeoutMs, shutdownTimeoutMs }) {
  if (typeof command !== "string" || !command || !Array.isArray(args) || args.some((arg) => typeof arg !== "string")) throw new TypeError("A command and string argv are required");
  const requestTimeout = duration(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT);
  const shutdownTimeout = duration(shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT);
  const safeEnv = Object.fromEntries(SAFE_ENV.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
  const child = spawn(command, args, { cwd, env: { ...safeEnv, ...env }, shell: false, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map();
  const writes = new Set();
  let sequence = 0;
  let failed;
  let closing;
  let closingStarted = false;
  let exited = false;
  let bytes = Buffer.alloc(0);
  const exitedPromise = new Promise((resolve) => child.once("close", () => { exited = true; resolve(); }));
  const fail = (error) => {
    if (failed) return;
    failed = error;
    if (typeof onFailure === "function") { try { onFailure(error); } catch {} }
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
    pending.clear();
    for (const reject of writes) reject(error);
    writes.clear();
    // Cleanup after an existing failure must not overwrite the root error.
    if (!closingStarted) void close().catch(() => {});
  };
  child.on("error", () => fail(transportError("Unable to spawn ACP executable")));
  child.stdin.on("error", () => fail(transportError("ACP stdin failed")));
  child.stdout.on("error", () => fail(transportError("ACP stdout failed")));
  child.stdout.on("end", () => fail(transportError(bytes.length ? "ACP stdout ended with an incomplete frame" : "ACP transport closed")));
  child.on("close", () => fail(transportError("ACP process exited")));

  function write(message, timeout = requestTimeout) {
    if (failed || closing) return Promise.reject(failed ?? transportError("ACP transport closed"));
    if (writes.size >= MAX_PENDING) return Promise.reject(transportError("Too many pending ACP writes"));
    let encoded;
    try { encoded = JSON.stringify(message) + "\n"; } catch { return Promise.reject(transportError("ACP message is not JSON serializable")); }
    if (Buffer.byteLength(encoded) > MAX_FRAME) return Promise.reject(transportError("ACP frame exceeds limit"));
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        writes.delete(finish);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => { const error = transportError("ACP write timed out"); finish(error); fail(error); }, timeout);
      writes.add(finish);
      try { child.stdin.write(encoded, (error) => {
        if (error) { const failure = transportError("ACP write failed"); finish(failure); fail(failure); }
        else finish();
      }); }
      catch { finish(transportError("ACP write failed")); fail(transportError("ACP write failed")); }
    });
  }

  async function respondToRequest(message) {
    let response;
    try {
      if (!onRequest) throw transportError("Method not found", -32601);
      // Decide synchronous requests in wire order, before a later frame can
      // change the state that authorizes the response.
      const decision = onRequest(message.method, message.params);
      const result = typeof decision?.then === "function" ? await decision : decision;
      response = { result: result ?? null };
    } catch (error) {
      response = { error: { code: Number.isInteger(error?.code) ? error.code : -32603, message: "Request failed" } };
    }
    await write({ jsonrpc: "2.0", id: message.id, ...response });
  }

  function receive(message) {
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") throw transportError("Malformed ACP message");
    if (Object.hasOwn(message, "method")) {
      if (typeof message.method !== "string" || !message.method || Object.hasOwn(message, "result") || Object.hasOwn(message, "error")) throw transportError("Malformed ACP request");
      if (!Object.hasOwn(message, "id")) {
        if (onNotification) {
          try { onNotification(message.method, message.params); }
          catch { throw transportError("ACP notification handler failed"); }
        }
      } else {
        if (!(typeof message.id === "string" || Number.isSafeInteger(message.id) || message.id === null)) throw transportError("Malformed ACP request id");
        void respondToRequest(message).catch(fail);
      }
      return;
    }
    if (!Number.isSafeInteger(message.id) || (Object.hasOwn(message, "result") === Object.hasOwn(message, "error"))) throw transportError("Malformed ACP response");
    if (message.error !== undefined && (!message.error || !Number.isInteger(message.error.code) || typeof message.error.message !== "string")) throw transportError("Malformed ACP response error");
    const entry = pending.get(message.id);
    if (!entry) return; // A response can arrive after its request timed out.
    if (entry.onResponse) {
      try { entry.onResponse(); }
      catch { throw transportError("ACP response handler failed"); }
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(transportError("ACP request failed", message.error.code));
    else entry.resolve(message.result);
  }

  child.stdout.on("data", (chunk) => {
    if (failed) return;
    bytes = Buffer.concat([bytes, chunk]);
    try {
      for (;;) {
        const end = bytes.indexOf(10);
        if (end < 0) break;
        if (end + 1 > MAX_FRAME) throw transportError("ACP frame exceeds limit");
        const frame = bytes.subarray(0, end);
        bytes = bytes.subarray(end + 1);
        const text = new TextDecoder("utf-8", { fatal: true }).decode(frame);
        let message;
        try { message = JSON.parse(text); } catch { throw transportError("Malformed ACP JSON frame"); }
        receive(message);
      }
      if (bytes.length >= MAX_FRAME) throw transportError("ACP frame exceeds limit");
    } catch (error) {
      fail(error instanceof Error && /^ACP |^Malformed ACP /.test(error.message) ? error : transportError("Malformed ACP input"));
    }
  });

  function request(method, params, options = {}) {
    if (failed || closing) return Promise.reject(failed ?? transportError("ACP transport closed"));
    if (typeof method !== "string" || !method) return Promise.reject(new TypeError("Method is required"));
    if (pending.size >= MAX_PENDING) return Promise.reject(transportError("Too many pending ACP requests"));
    // A v1 prompt response covers the entire turn. Waiting for it can be
    // unbounded without allowing a blocked stdin write to hang the transport.
    const timeout = options.timeoutMs === null ? null : duration(options.timeoutMs, requestTimeout);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = timeout === null ? undefined
        : setTimeout(() => { pending.delete(id); reject(transportError("ACP request timed out")); }, timeout);
      pending.set(id, { resolve, reject, timer, onResponse: options.onResponse });
      write({ jsonrpc: "2.0", id, method, params }, timeout ?? requestTimeout).catch((error) => {
        if (!pending.has(id)) return;
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      });
    });
  }

  function notify(method, params) {
    if (typeof method !== "string" || !method) return Promise.reject(new TypeError("Method is required"));
    return write({ jsonrpc: "2.0", method, params });
  }

  function close() {
    if (closing) return closing;
    closingStarted = true;
    closing = (async () => {
      fail(transportError("ACP transport closed"));
      child.stdin.end();
      const wait = () => new Promise((resolve) => {
        const timer = setTimeout(resolve, shutdownTimeout);
        exitedPromise.then(() => { clearTimeout(timer); resolve(); });
      });
      if (!exited) await wait();
      if (!exited) { child.stdin.destroy(); child.kill("SIGTERM"); await wait(); }
      if (!exited) { child.kill("SIGKILL"); await wait(); }
      if (!exited) throw transportError("Unable to reap ACP process");
    })();
    return closing;
  }
  return { request, notify, close };
}
