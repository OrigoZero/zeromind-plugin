#!/usr/bin/env bash
# The scripted path an agent takes, run inside a profile's container as its
# user: install the CLI from the live line, make a game engine, run Luau,
# capture, enter play, capture again, press a key and click, record a clip,
# read the status and the logs, describe the screen, close. Each step appends one JSON line to
# $REPORT/steps.jsonl (steps-<phase>.jsonl after the first phase) and keeps its
# output in $REPORT/<step>.log; the path stops at the first step that fails.
#
#   CLI      what npm installs (default: the newest GitHub release's tarball)
#   PHASE    "first" (default) runs every step; "again" skips the install
#   REPORT   where the report goes (default /report)
set -u
CLI="${CLI:-https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/zero-cli.tgz}"
PHASE="${PHASE:-first}"
REPORT="${REPORT:-/report}"
SUFFIX=$([ "$PHASE" = first ] || echo "-$PHASE")
export PATH="$HOME/.local/bin:$PATH"
mkdir -p "$REPORT"
T0=$(date +%s.%N)
# The engine's own log goes with the report, however the path ends.
keep_engine_log() {
  local chosen
  chosen=$(node -e 'try { process.stdout.write(require(process.argv[1]).root ?? "") } catch {}' \
    "${XDG_CONFIG_HOME:-$HOME/.config}/zero/data-root.json" 2>/dev/null)
  for root in "${ZERO_DATA_DIR:-}" "$chosen" "${XDG_DATA_HOME:-$HOME/.local/share}/zero"; do
    [ -n "$root" ] && [ -f "$root/local-engine.log" ] && { cp "$root/local-engine.log" "$REPORT/engine$SUFFIX.log"; break; }
  done
}
# A home folder held in memory: what the path left there and in /tmp, measured
# however the path ended (a step of its own, so a run over the limit fails).
measure_tmpfs() {
  [ -n "${TMPFS_LIMIT_MB:-}" ] || return 0
  local log="$REPORT/tmpfs-use$SUFFIX.log" used
  used=$(du -sxm "$HOME" /tmp 2>/dev/null | awk '{s+=$1} END {print s+0}')
  { echo "$used MiB in $HOME and /tmp (limit $TMPFS_LIMIT_MB)"; du -xm --max-depth=4 "$HOME" /tmp 2>/dev/null | sort -rn | head -12; } >"$log"
  node -e '
    const [used, limit, log, phase] = process.argv.slice(1);
    process.stdout.write(JSON.stringify({ step: "tmpfs-use", phase, ok: +used <= +limit, exit: +used <= +limit ? 0 : 1,
      timedOut: false, seconds: 0, mib: +used, tail: require("fs").readFileSync(log, "utf8").trimEnd() }) + "\n");
  ' "$used" "$TMPFS_LIMIT_MB" "$log" "$PHASE" >>"$REPORT/steps$SUFFIX.jsonl"
}
trap 'keep_engine_log; measure_tmpfs' EXIT

step() {
  local name="$1" limit="$2"
  shift 2
  local log="$REPORT/$name$SUFFIX.log" start end rc
  start=$(date +%s.%N)
  timeout --kill-after=10 "$limit" "$@" >"$log" 2>&1
  rc=$?
  end=$(date +%s.%N)
  node -e '
    const [name, rc, start, end, t0, log, phase] = process.argv.slice(1);
    const tail = require("fs").readFileSync(log, "utf8").trimEnd().split("\n").slice(-12).join("\n");
    process.stdout.write(JSON.stringify({ step: name, phase, ok: rc === "0", exit: Number(rc),
      timedOut: rc === "124" || rc === "137", seconds: +(end - start).toFixed(1), at: +(end - t0).toFixed(1), tail }) + "\n");
  ' "$name" "$rc" "$start" "$end" "$T0" "$log" "$PHASE" >>"$REPORT/steps$SUFFIX.jsonl"
  [ "$rc" = 0 ] || exit 1
}

{ id; grep PRETTY_NAME /etc/os-release; ldd --version 2>&1 | head -1; node -v; nproc; free -m | sed -n 2p
  df -h "$HOME" /tmp "$PWD" | tail -3; env | grep -i -E '^(https?_proxy|no_proxy|ssl_cert_file|node_extra_ca_certs)=' | sed -E 's#//[^@/]*@#//<redacted>@#'
} >"$REPORT/machine$SUFFIX.txt" 2>&1

if [ "$PHASE" = first ]; then
  step install 300 npm install -g --prefix "$HOME/.local" "$CLI"
fi
step new 900 zero new "Matrix probe"
step run 180 bash -c 'out=$(zero run "return 1 + 1"); rc=$?; echo "$out"; [ "$rc" = 0 ] && echo "$out" | grep -qx 2'
step capture 300 zero capture -o "$REPORT/shot1$SUFFIX.png"
step play 180 bash -c 'out=$(zero play); rc=$?; echo "$out"; [ "$rc" = 0 ] && echo "$out" | grep -q "\"mode\": \"play\""'
step capture-play 300 zero capture -o "$REPORT/shot2$SUFFIX.png"
step input 120 bash -c 'zero input key Space && zero input click 0.5 0.5'
step record 300 bash -c 'zero record -o "$REPORT/clip$SUFFIX.mp4" --seconds 3 && [ -s "$REPORT/clip$SUFFIX.mp4" ]'
step status 120 bash -c 'out=$(zero status); rc=$?; echo "$out"; [ "$rc" = 0 ] && echo "$out" | grep -q "^mode: *play"'
step logs 60 bash -c 'out=$(zero logs -n 20); rc=$?; echo "$out"; [ "$rc" = 0 ] && [ -n "$out" ]'
step describe 180 bash -c 'out=$(zero capture --describe); rc=$?; echo "$out"; [ "$rc" = 0 ] && echo "$out" | grep -q "^Play mode"'
step close 60 zero close
