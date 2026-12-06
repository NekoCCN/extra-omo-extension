import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { CommandError } from "../shared/command.js";
import { readRoute, selectPrimary, setRouteField } from "./config.js";

const exec = promisify(execFile);
export const sections = ["agents", "categories"];
export const followsParent = (route) => route.section === "agents" && route.name === "technical-lead";
export const availableModels = async (ctx) =>
  new Map((await ctx.modelRegistry.getAvailable()).map((model) => [`${model.provider}/${model.id}`, model]));

export async function readRoutes(cwd) {
  const executable = process.env.OMO_EXT_OMO ?? "omo";
  const script = /\.(?:js|mjs|cjs)$/i.test(executable);
  const args = ["doctor", "--models", "--json"];
  let report;
  try {
    const { stdout } = await exec(script ? process.execPath : executable, script ? [executable, ...args] : args, {
      cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
    });
    report = JSON.parse(stdout);
  } catch {
    throw new CommandError("native_routes_unavailable", "Could not read routes from the OMO model report.");
  }
  if (!report || sections.some((name) => !Array.isArray(report[name]))) {
    throw new CommandError("native_routes_unavailable", "The OMO model report has an unsupported format.");
  }
  return sections.flatMap((section) => report[section].flatMap(({ name, primary, status }) =>
    typeof name === "string" ? [{ kind: "native", section, name, primary: primary ?? null, status, profile: report.configProfile ?? null }] : [],
  ));
}

export async function readUserConfig() {
  const directory = join(homedir(), ".omo");
  for (const filename of ["omo.jsonc", "omo.json"]) {
    const path = join(directory, filename);
    try {
      const stat = await lstat(path);
      if (!stat.isFile()) throw new CommandError("config_read_only", "只允许编辑普通的 OMO 配置文件。");
      return { path, source: await readFile(path, "utf8"), mode: stat.mode & 0o777, exists: true };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return { path: join(directory, "omo.jsonc"), source: "{}\n", mode: 0o600, exists: false };
}

export async function saveConfig(config, source) {
  await mkdir(dirname(config.path), { recursive: true });
  const tmp = `${config.path}.subagent-model-${randomUUID()}.tmp`;
  await writeFile(tmp, source, { flag: "wx", mode: config.mode });
  try {
    const live = await readUserConfig();
    if (live.path !== config.path || live.exists !== config.exists || live.source !== config.source) {
      throw new CommandError("config_changed", "配置已变更；没有覆盖，请重新读取。");
    }
    await rename(tmp, config.path);
  } catch (error) {
    await unlink(tmp);
    throw error;
  }
}

export function detailsFor(route, config) {
  const { section, name, profile, primary } = route;
  return readRoute(config.source, section, name, profile, primary);
}

export async function thinkingLevels(ctx, route) {
  const current = (await availableModels(ctx)).get(route.primary);
  if (!current) throw new CommandError("model_unavailable", "当前模型不可用，无法核对 Thinking 档位。");
  const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
  const levels = getSupportedThinkingLevels(current);
  return levels.length ? levels : ["off"];
}

export async function editFor(ctx, route, config, { field, value }) {
  const { section, name, profile, primary } = route;
  if (route.status === "disabled") throw new CommandError("route_disabled", "该路由已禁用。");
  if (followsParent(route) && field !== "description") {
    throw new CommandError("inherits_parent", "该角色跟随父会话模型，不接受固定模型或 Thinking。");
  }
  const details = detailsFor(route, config);
  switch (field) {
    case "model": {
      if (typeof value !== "string" || !(await availableModels(ctx)).has(value)) {
        throw new CommandError("model_unavailable", "目标不在当前 OMO 可用模型中。");
      }
      return value === primary ? config.source : selectPrimary(config.source, section, name, value, undefined, profile);
    }
    case "reasoning": {
      if (!(await thinkingLevels(ctx, route)).includes(value)) {
        throw new CommandError("invalid_reasoning", "当前模型不支持该 Thinking 档位。");
      }
      return value === details.reasoning ? config.source : setRouteField(config.source, section, name, field, value, profile, primary);
    }
    case "description": {
      if (value !== null && (typeof value !== "string" || value.length > 4096)) {
        throw new CommandError("invalid_arguments", "描述必须为不超过 4096 字符的文本，或 null。");
      }
      const next = value?.trim() || undefined;
      return next === details.description ? config.source : setRouteField(config.source, section, name, field, next, profile, primary);
    }
    default:
      throw new CommandError("invalid_arguments", "字段必须是 model、reasoning 或 description。");
  }
}
