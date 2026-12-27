// The process that holds a local engine (`local-engine.ts`): it starts the
// engine as a sub-client with its stdin open, writes its output to the log,
// states the port the engine announces in the state file, and stays until the
// engine ends. A sub-client ends when its stdin closes, so SIGTERM here closes
// it and the engine shuts down. Run by the CLI with `ZERO_LOCAL_ENGINE`
// stating what to start, and the sub-client's credentials in its environment.
// When an engine that served ends, the state says why (the engine's own
// reason when it stopped itself after an idle period) until the CLI starts or
// closes it again.

import { spawn } from "node:child_process";
import { createWriteStream, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

type Spec = {
  id: string;
  name: string;
  world?: string;
  dir?: string;
  idleMinutes?: number;
  binary: string;
  args: string[];
  state: string;
  log: string;
  softwareRendering: boolean;
};

const spec = JSON.parse(process.env.ZERO_LOCAL_ENGINE ?? "{}") as Spec;
const token = process.env.ZERO_SUBCLIENT_TOKEN ?? "";
const env = { ...process.env };
delete env.ZERO_LOCAL_ENGINE;

/** Write `value` to the state file whole, readable by this user only. */
function state(value: Record<string, unknown>): void {
  const temporary = `${spec.state}.${process.pid}`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(temporary, spec.state);
}

/** When process `pid` started (`/proc/<pid>/stat` field 22), where the kernel states it. */
function start(pid: number | undefined): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

/** Say in the state file that the engine stopped and why, when it still states this keeper's engine. */
function stopped(reason: string): void {
  try {
    if (JSON.parse(readFileSync(spec.state, "utf8")).keeper !== process.pid) return;
  } catch {
    return;
  }
  try {
    state({
      id: spec.id,
      name: spec.name,
      ...(spec.world ? { world: spec.world } : {}),
      ...(spec.dir ? { dir: spec.dir } : {}),
      stopped: reason,
      stoppedAt: new Date().toISOString(),
      log: spec.log,
    });
  } catch {
    rmSync(spec.state, { force: true });
  }
}

const log = createWriteStream(spec.log, { flags: "w", mode: 0o600 });
log.on("error", (error) => {
  state({ id: spec.id, name: spec.name, exited: `the log ${spec.log} cannot be written: ${error.message}`, log: spec.log });
  process.exit(1);
});
const engine = spawn(spec.binary, spec.args, { stdio: ["pipe", "pipe", "pipe"], env, windowsHide: true });
let announced = false;
let pending = "";
/** The reason the engine gave for stopping itself, from its log line. */
let ownReason: string | undefined;
let recent = "";
const noteReason = (chunk: Buffer) => {
  recent = (recent + chunk.toString("utf8")).slice(-8192);
  const said = /\[idle-exit\] stopping: ([^\r\n]+)/.exec(recent)?.[1];
  if (said) ownReason = said;
};
engine.stdout.on("data", (chunk: Buffer) => {
  log.write(chunk);
  noteReason(chunk);
  if (announced) return;
  pending += chunk.toString("utf8");
  const port = pending.match(/ZERO_SUBCLIENT_READY \S+ port=(\d+)/)?.[1];
  if (port) {
    announced = true;
    pending = "";
    state({
      id: spec.id,
      name: spec.name,
      ...(spec.world ? { world: spec.world } : {}),
      ...(spec.dir ? { dir: spec.dir } : {}),
      binary: spec.binary,
      pid: engine.pid,
      keeper: process.pid,
      pidStart: start(engine.pid),
      keeperStart: start(process.pid),
      port: Number(port),
      token,
      softwareRendering: spec.softwareRendering,
      ...(spec.idleMinutes ? { idleMinutes: spec.idleMinutes } : {}),
      log: spec.log,
      startedAt: new Date().toISOString(),
    });
  } else if (pending.length > 65536) pending = pending.slice(-4096);
});
engine.stderr.on("data", (chunk: Buffer) => {
  log.write(chunk);
  noteReason(chunk);
});
engine.on("error", (error) => {
  log.write(`\n${error.message}\n`);
  state({ id: spec.id, name: spec.name, exited: error.message, log: spec.log });
  process.exit(1);
});
/** How long what the ended engine wrote is read for, when a process it started holds its output open. */
const LAST_OUTPUT_MS = 1_000;
let ended = false;
/** State how the engine ended, and end. */
function end(code: number | null, signal: NodeJS.Signals | null): void {
  if (ended) return;
  ended = true;
  if (!announced) state({ id: spec.id, name: spec.name, exited: code ?? signal ?? "unknown", log: spec.log });
  else
    stopped(
      ownReason
        ? `it stopped itself: ${ownReason}`
        : closing
          ? "it was closed"
          : `its process ended (${signal ? `signal ${signal}` : `exit ${code}`})`,
    );
  log.end(() => process.exit(0));
}
// The engine's last lines, its own reason among them, can still be unread when
// its process ends; `close` comes once they are read.
engine.on("close", end);
engine.on("exit", (code, signal) => setTimeout(() => end(code, signal), LAST_OUTPUT_MS));
/** Whether this keeper was asked to end the engine. */
let closing = false;
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => {
    closing = true;
    engine.stdin.end();
  });
