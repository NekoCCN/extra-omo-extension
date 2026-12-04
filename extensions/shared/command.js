export const commandPrefix = "OMO_EXT_V1 ";

export class CommandError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CommandError";
    this.code = code;
  }
}

export function parseRequest(source) {
  if (Buffer.byteLength(source) > 64 * 1024) {
    throw new CommandError("invalid_arguments", "The request exceeds 64 KiB.");
  }
  let value;
  try {
    value = JSON.parse(source || "{}");
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new CommandError("invalid_arguments", "Expected a JSON object.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CommandError("invalid_arguments", "Expected a JSON object.");
  }
  return value;
}

export function requireFields(input, allowed) {
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new CommandError("invalid_arguments", `Accepted fields: ${allowed.join(", ") || "none"}.`);
  }
}

export function commandFailure(command, error) {
  const diagnostic = error instanceof CommandError
    ? { code: error.code, message: error.message }
    : { code: "command_failed", message: "The extension command could not complete." };
  return { version: 1, command, ok: false, error: diagnostic };
}

export function machineCommand(args, ctx, command, run) {
  const raw = args.trim();
  if (!/^--json(?:\s|$)/u.test(raw)) return undefined;
  return (async () => {
    let payload;
    try {
      const result = await run(parseRequest(raw.slice(6).trim()));
      payload = { version: 1, command, ok: true, result: result ?? null };
    } catch (error) {
      payload = commandFailure(command, error);
    }
    ctx.ui.notify(commandPrefix + JSON.stringify(payload), payload.ok ? "info" : "error");
  })();
}
