import { expect, test } from "bun:test";
import { CommandError, commandPrefix, machineCommand } from "./command.js";

function harness() {
  const notifications = [];
  return {
    context: { ui: { notify: (message, level) => notifications.push({ message, level }) } },
    result() {
      expect(notifications).toHaveLength(1);
      const [{ message, level }] = notifications;
      expect(message.startsWith(commandPrefix)).toBe(true);
      return { ...JSON.parse(message.slice(commandPrefix.length)), level };
    },
  };
}

test("machine mode preserves spaces in values and emits one command-correlated result", async () => {
  const { context, result } = harness();
  await machineCommand('--json {"description":"two words"}', context, "route", ({ description }) => description);
  expect(result()).toEqual({ version: 1, command: "route", ok: true, result: "two words", level: "info" });
});

test("non-object JSON fails before any command operation executes", async () => {
  const { context, result } = harness();
  await machineCommand("--json []", context, "route", () => {
    throw new CommandError("ran_operation", "Invalid input reached the operation.");
  });
  expect(result()).toMatchObject({ ok: false, error: { code: "invalid_arguments" }, level: "error" });
});

test("machine diagnostics do not forward unexpected backend data", async () => {
  const { context, result } = harness();
  await machineCommand("--json", context, "route", () => {
    throw new Error("raw-account-context");
  });
  const error = result();
  expect(error).toMatchObject({ ok: false, error: { code: "command_failed" } });
  expect(JSON.stringify(error)).not.toContain("raw-account-context");
});

test("legacy and interactive arguments are left to the owning command", () => {
  const { context } = harness();
  expect(machineCommand("external-agy --json", context, "route", () => {
    throw new Error("legacy command was intercepted");
  })).toBeUndefined();
});
