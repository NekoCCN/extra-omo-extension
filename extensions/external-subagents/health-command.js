import { CommandError, machineCommand, requireFields } from "../shared/command.js";
import { getExternalBindings, probeExternal } from "./external-models.js";

async function resultsFor(ctx, bindings, role, verify) {
  const results = [];
  for (const name of role ? [role] : Object.keys(bindings.roles)) {
    const { health } = await probeExternal(ctx, bindings, name, { verify });
    results.push(health);
  }
  return { results };
}

function parse(args) {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const json = words.includes("--json");
  const verify = words.includes("--verify");
  const roles = words.filter((word) => !word.startsWith("--"));
  const invalid = words.some((word) => word.startsWith("--") && word !== "--json" && word !== "--verify")
    || words.filter((word) => word === "--json").length > 1
    || words.filter((word) => word === "--verify").length > 1 || roles.length > 1;
  return { json, verify, role: roles[0], invalid };
}

async function show(ctx, result) {
  const model = result.model;
  const details = [
    `Status: ${result.status} | Auth: ${result.auth ?? "unknown"} | Verify: ${result.verification ?? "not_run"}`,
    `Configured: ${model?.configured ?? "unknown"}`,
    `Selected: ${model?.selected ?? "unknown"} | Match: ${model?.match ?? "unknown"}`,
    `Backend: ${result.backend ?? "unknown"} | ACP: ${result.negotiatedProtocol ?? "not negotiated"}`,
  ];
  const models = model?.choices ?? [];
  const modelLabel = ({ label, id }) => `${label ?? id ?? "Unknown"}${id && label !== id ? ` · ${id}` : ""}`;
  if (typeof ctx.ui.custom !== "function") {
    return ctx.ui.select(`ACP health: ${result.role}`, [
      "Refresh", "Dismiss", ...details,
      ...(models.length ? models.map((item) => `Model: ${modelLabel(item)}`) : ["Models: unknown"]),
    ]);
  }
  const { pickList } = await import("../subagent-model/model-picker.js");
  for (;;) {
    const action = await pickList(ctx.ui, {
      title: `ACP health · ${result.role}`, details,
      items: [
        { value: "Refresh", label: "Refresh · no model prompt" },
        ...(models.length ? [{ value: "Models", label: `Advertised models · ${models.length}` }] : []),
        { value: "Dismiss", label: "Dismiss" },
      ],
    });
    if (action !== "Models") return action;
    await pickList(ctx.ui, {
      title: "Advertised models · read only", search: true,
      items: models.map((item) => ({ value: item.id, label: modelLabel(item) })),
    });
  }
}

export default function healthCommand(pi) {
  pi.registerCommand("acp-health", {
    description: "Inspect configured external ACP adapter health",
    async handler(args, ctx) {
      // The legacy bare --json spelling still returns its original receipt.
      if (/^\s*--json\s+[\[{]/u.test(args)) return machineCommand(args, ctx, "acp-health", (input) => {
        requireFields(input, ["role", "verify", "confirm"]);
        const { role, verify, confirm } = input;
        if ((role !== undefined && (typeof role !== "string" || !role)) ||
            (verify !== undefined && typeof verify !== "boolean") ||
            (confirm !== undefined && typeof confirm !== "boolean")) {
          throw new CommandError("invalid_arguments", "Expected a role and optional boolean verify/confirm flags.");
        }
        if (verify && (!role || confirm !== true)) {
          throw new CommandError("confirmation_required", "Verification sends one model prompt; name a role and set confirm to true.");
        }
        return resultsFor(ctx, getExternalBindings(ctx), role, verify === true);
      });
      const request = parse(args);
      const finish = (value) => ctx.ui.notify(
        request.json ? `ACP_HEALTH ${JSON.stringify(value)}` : value.error,
        value.error ? "error" : "info",
      );
      if (request.invalid) return finish({ error: "invalid_arguments" });
      if (request.json && request.verify && !request.role) return finish({ error: "verify_requires_role" });
      let bindings;
      try {
        bindings = getExternalBindings(ctx);
      } catch {
        return finish({ error: "manifest_unavailable" });
      }
      const { roles } = bindings;
      if (request.role && !Object.hasOwn(roles, request.role)) return finish({ error: "unknown_role" });
      if (request.json) {
        return finish(await resultsFor(ctx, bindings, request.role, request.verify));
      }
      if (ctx.mode !== "tui") return finish({ error: "interactive_ui_required" });
      const names = Object.keys(roles);
      if (!names.length) return finish({ error: "no_roles" });
      const role = request.role ?? await ctx.ui.select("ACP health: select role", names);
      if (!role || !Object.hasOwn(roles, role)) return;
      let verify = request.verify;
      for (;;) {
        const { health: result } = await probeExternal(ctx, bindings, role, { verify });
        verify = false;
        let action;
        do {
          action = await show(ctx, result);
        } while (action !== undefined && action !== "Refresh" && action !== "Dismiss");
        if (action !== "Refresh") return;
      }
    },
  });
}
