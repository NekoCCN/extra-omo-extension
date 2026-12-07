import { expect, test } from "bun:test";
import { splitSessionMode } from "../../bin/omo-session.js";

test("passes native arguments through and consumes the launch selector", () => {
  expect(splitSessionMode(["--session", "session with spaces.jsonl", "--session-mode", "purechat", "--mode", "rpc"])).toEqual({
    mode: "purechat", args: ["--session", "session with spaces.jsonl", "--mode", "rpc"],
  });
  expect(splitSessionMode(["--session-mode=liner", "--", "--session-mode=chat"])).toEqual({
    mode: "liner", args: ["--", "--session-mode=chat"],
  });
});

test("leaves normal launches untouched and rejects an ambiguous selector", () => {
  expect(splitSessionMode(["--", "--session-mode", "chat"])).toEqual({
    mode: undefined, args: ["--", "--session-mode", "chat"],
  });
  expect(() => splitSessionMode(["--session-mode", "--resume"])).toThrow("requires a mode");
  expect(() => splitSessionMode(["--session-mode=chat", "--session-mode", "pure"])).toThrow("only once");
});
