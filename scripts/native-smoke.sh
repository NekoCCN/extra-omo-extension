#!/usr/bin/env bash
set -euo pipefail

omo=${1:?Usage: bash scripts/native-smoke.sh /absolute/path/to/omo}
version=${2:-5.1.108}
repo=$(cd -- "$(dirname -- "$0")/.." && pwd)
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
mkdir -p "$root/home" "$root/project" "$root/tmp"

isolated() {
  env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" \
    XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data" \
    XDG_CACHE_HOME="$root/cache" XDG_STATE_HOME="$root/state" \
    OMO_CODING_AGENT_DIR="$root/agent" SENPI_CODING_AGENT_DIR="$root/agent" \
    PI_CODING_AGENT_DIR="$root/agent" OMO_OFFLINE=1 SENPI_OFFLINE=1 PI_OFFLINE=1 \
    DO_NOT_TRACK=1 "$@"
}

reported=$(cd -- "$root/project" && isolated "$omo" --version)
[[ $reported == "omo $version" || $reported == "omo $version "* ]]
printf '%s\n' "$reported"

check() {
  local command=$1 assertion=$2 expected=${3:-0} receipt status=0
  receipt=$(isolated node "$repo/bin/omo-ext.js" "$command" \
    --omo "$omo" --cwd "$root/project" --json) || status=$?
  if [[ $status != "$expected" ]]; then
    printf '%s: wanted exit %s, got %s: %s\n' "$command" "$expected" "$status" "$receipt" >&2
    return 1
  fi
  printf '%s\n' "$receipt" | node -e '
    const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const [command, shape] = process.argv.slice(1);
    const assert = require("node:assert/strict");
    assert.equal(r.version, 1);
    assert.equal(r.command, command);
    if (shape === "unsupported") {
      assert.equal(r.ok, false);
      assert.equal(r.error.code, shape);
    } else {
      assert.equal(r.ok, true);
      assert.ok(({ mode: () => r.result.mode === "omo",
        prompts: () => r.result.prompts.length === 0,
        routes: () => r.result.routes.some(route => route.kind === "native"),
        agents: () => r.result.scope === "next_staged_runtime" && r.result.agents.length === 0,
        actions: () => r.result.interactive === false && r.result.actions.length > 0,
        background: () => r.result.scope === "session" && r.result.tasks.length === 0,
        detail: () => r.result.scope === "parent-session" })[shape](), JSON.stringify(r));
    }
  ' "$command" "$assertion"
  printf '%s: %s\n' "$command" "$assertion"
}

check mode mode
check prompts prompts
# Stock Native has no usable context window without a configured model.
check auto-compact unsupported 1
check subagent-model routes
check acp-model agents
check actions actions
check background background
check agent-detail detail
