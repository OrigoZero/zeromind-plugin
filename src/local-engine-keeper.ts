// The process that holds a local engine (`local-engine.ts`): it starts the
// engine as a sub-client with its stdin open, writes its output to the log,
// states the port the engine announces in the state file, and stays until the
// engine ends. A sub-client ends when its stdin closes, so SIGTERM here closes
// it and the engine shuts down. Run by the CLI with `ZERO_LOCAL_ENGINE`
// stating what to start, and the sub-client's credentials in its environment.

import { spawn } from "node:child_process";
import { createWriteStream, renameSync, writeFileSync } from "node:fs";

type Spec = {
  name: string;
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

const log = createWriteStream(spec.log, { flags: "w", mode: 0o600 });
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
      pid: engine.pid,
      keeper: process.pid,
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
  log.end(() => process.exit(0));
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
  process.on(signal, () => engine.stdin.end());
