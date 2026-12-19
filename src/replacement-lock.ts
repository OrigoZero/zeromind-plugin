// The lock every writer of a shared file takes from its read to its
// replacement, the same lock the Zero engine and its development proxy take
// (`zero_fs::atomic::lock_replacements`): an exclusive advisory lock on
// `.<name>.lock` beside the file, `flock(2)` on Linux and macOS and
// `LockFileEx` over the whole file on Windows. Node has no file-lock call, so a
// small system program holds the lock for the CLI while it writes: `flock`
// (util-linux) or `perl` on Linux and macOS, PowerShell on Windows. The holder
// reads its stdin until it closes, so the lock is released when the CLI is
// done or exits. Where PowerShell cannot run (removed, blocked by a policy, or
// held to its constrained language on a managed computer), the CLI opens the
// file on Windows with no sharing instead (`holdAlone`).

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, win32 } from "node:path";

/** How long a writer waits for another writer to release the lock, as the engine waits. */
export const REPLACEMENT_LOCK_WAIT_MS = 10_000;

/** How long a holder may take to start, beside its wait: PowerShell is slow to on a busy computer. */
const HOLDER_START_MS = 20_000;

/** The lock file beside `path` that every writer of `path` locks. */
export const replacementLockPath = (path: string): string =>
  join(dirname(path), `.${basename(path)}.lock`);

/** Another process held the lock for the whole wait. */
export class LockHeld extends Error {}

/**
 * A program that takes the lock named by `ZERO_LOCK_PATH`, prints `locked`,
 * and holds it until stdin closes. One that cannot bound its own wait
 * (`endless`) is stopped when the wait is over.
 */
export type LockHolder = { program: string; args: string[]; endless?: boolean };

const PERL_HOLDER = [
  "use Fcntl qw(:flock O_RDWR O_CREAT);",
  'sysopen(my $f, $ENV{ZERO_LOCK_PATH}, O_RDWR|O_CREAT, 0600) or die "$!\\n";',
  "my $end = time + $ENV{ZERO_LOCK_WAIT};",
  "until (flock($f, LOCK_EX|LOCK_NB)) { exit 75 if time > $end; select(undef, undef, undef, 0.02); }",
  '$| = 1; print "locked\\n";',
  "1 while sysread(STDIN, my $b, 4096);",
].join(" ");

const POWERSHELL_HOLDER = [
  "$ErrorActionPreference = 'Stop';",
  "$end = (Get-Date).AddSeconds([double]$env:ZERO_LOCK_WAIT);",
  "$f = [System.IO.File]::Open($env:ZERO_LOCK_PATH, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]'ReadWrite, Delete');",
  "while ($true) { try { $f.Lock(0, [long]::MaxValue); break } catch [System.IO.IOException] { if ((Get-Date) -gt $end) { exit 75 }; Start-Sleep -Milliseconds 20 } }",
  "[Console]::Out.WriteLine('locked'); [Console]::Out.Flush();",
  "$null = [Console]::In.ReadToEnd();",
].join(" ");

/** The holders tried in order on `platform`. */
export function lockHolders(platform: NodeJS.Platform = process.platform): LockHolder[] {
  if (platform === "win32")
    return [
      {
        // By its full path: PATH may lack its folder, and a name is looked up in the working folder first.
        program: win32.join(
          process.env.SystemRoot || "C:\\Windows",
          "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        ),
        args: ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_HOLDER],
      },
    ];
  return [
    {
      // No `-w`: BusyBox's flock (Alpine) does not know it.
      program: "flock",
      args: ["-x", "$ZERO_LOCK_PATH", "-c", "echo locked; exec cat >/dev/null"],
      endless: true,
    },
    { program: "perl", args: ["-e", PERL_HOLDER] },
  ];
}

type Held = { release: () => Promise<void> };

const stillHeld = (lockPath: string, waitMs: number): LockHeld =>
  new LockHeld(`${lockPath} is held by another writer and was not released within ${waitMs} ms`);

/**
 * Start `holder` and wait until it holds the lock. Answers why it could not
 * when it stopped at once (a program missing here, or one without these
 * options), and throws when the lock stayed held for the whole wait.
 */
async function hold(holder: LockHolder, lockPath: string, waitMs: number): Promise<Held | string> {
  const env = {
    ...process.env,
    ZERO_LOCK_PATH: lockPath,
    ZERO_LOCK_WAIT: String(Math.max(1, Math.ceil(waitMs / 1000))),
  };
  // `flock` takes its file as an argument; it is named in the environment for every holder.
  const args = holder.args.map((a) => (a === "$ZERO_LOCK_PATH" ? lockPath : a));
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(holder.program, args, { env, windowsHide: true, stdio: "pipe" });
  } catch (error) {
    return `${holder.program}: ${(error as Error).message}`;
  }
  return new Promise<Held | string>((resolve, reject) => {
    let output = "";
    let errors = "";
    let settled = false;
    const exited = new Promise<void>((done) => child.once("close", () => done()));
    // Its stdin closes too, so one that took the lock at this very moment lets go of it.
    // One that bounds its own wait and says nothing long after it is stuck, and the next is tried.
    const timer = setTimeout(
      () => {
        settle(
          holder.endless ? stillHeld(lockPath, waitMs) : `${holder.program} did not answer in time`,
        );
        child.stdin.end();
        child.kill();
      },
      holder.endless ? waitMs : waitMs + HOLDER_START_MS,
    );
    child.stdin.on("error", () => undefined);
    const settle = (value: Held | string | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (value instanceof Error) reject(value);
      else resolve(value);
    };
    child.once("error", (error: NodeJS.ErrnoException) => {
      // A program this system does not have, or refuses to start: the next holder is tried.
      settle(
        error.code === "ENOENT"
          ? `${holder.program} is not installed`
          : `${holder.program}: ${error.message}`,
      );
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => {
      errors += text;
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      output += text;
      if (output.includes("locked"))
        settle({
          release: async () => {
            // A holder that already exited released the lock with it; its closed pipe is not an error.
            child.stdin.end();
            await exited;
          },
        });
    });
    child.once("close", (code) => {
      if (settled) return;
      // 75: the holder found the lock held for the whole wait. One that stopped
      // with another code could not run here, however long it took to say so.
      if (code === 75)
        settle(stillHeld(lockPath, waitMs));
      else settle(`${holder.program} stopped (${code}): ${errors.trim() || "no output"}`);
    });
  });
}

/** libuv's flag for opening a file on Windows with no sharing; Node passes it through and does not name it. */
const UV_FS_O_EXLOCK = 0x10000000;

/** Another program has the file open in a way that keeps this one out. */
const sharingViolation = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException).code === "EBUSY";

/**
 * Hold the lock file on Windows without a helper program, by having it open
 * with no sharing: that fails while any other program has the file open, which
 * every holder and waiter of the lock does, and keeps them from opening it
 * until it is closed. Windows closes it when the CLI ends.
 */
async function holdAlone(lockPath: string, waitMs: number): Promise<Held> {
  const end = Date.now() + waitMs;
  for (;;) {
    try {
      const file = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | UV_FS_O_EXLOCK, 0o600);
      return { release: async () => closeSync(file) };
    } catch (error) {
      if (!sharingViolation(error)) throw error;
      if (Date.now() >= end) throw stillHeld(lockPath, waitMs);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

/** Why a file of the CLI's could not be written, and what to change when its folder takes no writes. */
const unwritable = (path: string, error: unknown): unknown => {
  const { code } = error as NodeJS.ErrnoException;
  if (!["EACCES", "EPERM", "EROFS"].includes(code ?? "")) return error;
  return new Error(
    `Cannot write in ${dirname(path)} (${code}), where the CLI keeps this computer's ZeroMind sign-in and settings. Make it writable, or set ZEROMIND_CONFIG_DIR to a folder that is.`,
    { cause: error },
  );
};

/**
 * Run `work` while holding the replacement lock of `path`, the lock the engine
 * and the proxy take for every read-modify-replace of the same file. The
 * directory of `path` is created when missing.
 */
export async function withReplacementLock<T>(
  path: string,
  work: () => T | Promise<T>,
  options: { waitMs?: number; holders?: LockHolder[] } = {},
): Promise<T> {
  const waitMs = options.waitMs ?? REPLACEMENT_LOCK_WAIT_MS;
  const lockPath = replacementLockPath(path);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Created owner-only, as the engine creates it, before a holder opens it.
    closeSync(openSync(lockPath, "a", 0o600));
  } catch (error) {
    // One a holder has open with no sharing is there already.
    if (!sharingViolation(error)) throw unwritable(path, error);
  }
  const holders = options.holders ?? lockHolders();
  let held: Held | undefined;
  const reasons: string[] = [];
  for (const holder of holders) {
    const outcome = await hold(holder, lockPath, waitMs);
    if (typeof outcome !== "string") {
      held = outcome;
      break;
    }
    reasons.push(outcome);
  }
  if (!held && process.platform === "win32") held = await holdAlone(lockPath, waitMs);
  if (!held)
    throw new Error(
      `No program here could hold the lock on ${lockPath} (${reasons.join("; ")}). Install ${holders
        .map((h) => h.program)
        .join(" or ")}.`,
    );
  try {
    // Each holder stamps the lock as it takes it, so a writer waiting in
    // another process sees the lock change hands.
    const now = new Date();
    utimesSync(lockPath, now, now);
    return await work();
  } finally {
    await held.release();
  }
}

/** Replace `path` with `contents` in one step, readable by its owner alone. */
export function writeAtomicOwnerOnly(path: string, contents: string): void {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* The write's own error names the failure. */
    }
    throw unwritable(path, error);
  }
}
