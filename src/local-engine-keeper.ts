// The process that holds a local engine (`local-engine.ts`): it starts the
// engine as a sub-client with its stdin open, writes its output to the log,
// states the port the engine announces in the state file, and stays until the
// engine ends. A sub-client ends when its stdin closes, so SIGTERM here closes
// it and the engine shuts down. Run by the CLI with `ZERO_LOCAL_ENGINE`
// stating what to start, and the sub-client's credentials in its environment.

import { spawn } from "node:child_process";
import { createWriteStream, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

type Spec = {
  name: string;
  world?: string;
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

/** Remove the state file when it still states this keeper's engine. */
function forget(): void {
  try {
    if (JSON.parse(readFileSync(spec.state, "utf8")).keeper === process.pid) rmSync(spec.state, { force: true });
  } catch {
    /* No state, or another's. */
  }
}

const log = createWriteStream(spec.log, { flags: "w", mode: 0o600 });
log.on("error", (error) => {
  state({ name: spec.name, exited: `the log ${spec.log} cannot be written: ${error.message}`, log: spec.log });
  process.exit(1);
});
const engine = spawn(spec.binary, spec.args, { stdio: ["pipe", "pipe", "pipe"], env, windowsHide: true });
let announced = false;
let pending = "";
engine.stdout.on("data", (chunk: Buffer) => {
  log.write(chunk);
  if (announced) return;
  pending += chunk.toString("utf8");
  const port = pending.match(/ZERO_SUBCLIENT_READY \S+ port=(\d+)/)?.[1];
  if (port) {
    announced = true;
    pending = "";
    state({
      name: spec.name,
      ...(spec.world ? { world: spec.world } : {}),
      pid: engine.pid,
      keeper: process.pid,
      pidStart: start(engine.pid),
      keeperStart: start(process.pid),
      port: Number(port),
      token,
      softwareRendering: spec.softwareRendering,
      log: spec.log,
      startedAt: new Date().toISOString(),
    });
  } else if (pending.length > 65536) pending = pending.slice(-4096);
});
engine.stderr.on("data", (chunk: Buffer) => log.write(chunk));
engine.on("error", (error) => {
  log.write(`\n${error.message}\n`);
  state({ name: spec.name, exited: error.message, log: spec.log });
  process.exit(1);
});
engine.on("exit", (code, signal) => {
  if (!announced) state({ name: spec.name, exited: code ?? signal ?? "unknown", log: spec.log });
  else forget();
  log.end(() => process.exit(0));
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => engine.stdin.end());
