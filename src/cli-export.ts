// `zero export --web <dir>`: the world as a static web folder any host serves
// as it stands, with no special headers: a site a chat agent publishes, a free
// page host, a folder on a web server. ZeroMind seals the world for the engine
// build its web export carries and lays the folder out (the `web` export
// target); this command asks for it, waits, and unpacks it.
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { request } from "./network.js";
import { issuer, zmGet, zmPost } from "./zeromind-client.js";

export const EXPORT_HELP = `zero export --web <dir> [--world <guid>] [--commit <commit or branch>]
                                        write the published world as a static web folder that plays from
                                        any static host with no special headers (a site, a page host)
`;

/** The most one publish of a folder should carry: ChatGPT Sites refuses a push over 64 MiB. */
export const PUBLISH_BATCH_BYTES = 60 * 1024 * 1024;

/** How long an export may take before the command gives up waiting. */
const EXPORT_WAIT_MS = 30 * 60 * 1000;
const POLL_MS = 3000;

export type ExportOptions = { dir: string; world?: string; commit?: string };

export function parseExport(args: string[]): ExportOptions {
  let dir: string | undefined;
  let world: string | undefined;
  let commit: string | undefined;
  let web = false;
  const usage = `Usage: ${EXPORT_HELP.split("\n")[0]}`;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value\n${usage}`);
      return v;
    };
    if (flag === "--web") {
      web = true;
      dir = value();
    } else if (flag === "--world") world = value();
    else if (flag === "--commit") commit = value();
    else throw new Error(`Unexpected argument: ${flag}\n${usage}`);
  }
  if (!web || !dir)
    throw new Error(`zero export writes a static web folder: name it with --web <dir>\n${usage}`);
  if (
    world !== undefined &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(world)
  )
    throw new Error(
      `--world takes a world's guid, such as 6e0457e2-2d0e-40eb-b80c-db1fb3eb375e; '${world}' is not one`,
    );
  return { dir, world, commit };
}

/** One export as ZeroMind's state route answers it. */
export type ExportView = {
  id: string;
  world_guid: string;
  commit_id: string;
  engine_commit: string;
  target: string;
  state: "queued" | "producing" | "ready" | "failed";
  stage: string;
  progress_pct: number;
  size_bytes?: number;
  extracted_bytes?: number;
  file_count?: number;
  zip_sha256?: string;
  download_url?: string;
  error_class?: string;
  error_message?: string;
  limit?: { kind: string; limit: number; actual: number };
};

/** Why an export failed, in a sentence the agent can act on. */
export function failure(view: ExportView): string {
  const why = view.error_message ? `: ${view.error_message}` : "";
  if (view.error_class === "too_large" && view.limit)
    return `The export is larger than a static host takes (${view.limit.kind}: ${view.limit.actual} over ${view.limit.limit})${why}`;
  if (view.error_class === "commit_not_found")
    return `The world has no published commit to export: zero publish first${why}`;
  return `The export failed (${view.error_class ?? "unknown"})${why}`;
}

/**
 * A refusal of the export request in a sentence the agent can act on: a
 * guest's world exports for the web only while it is shared by link (zero
 * publish shares it), and guests' exports are bounded per day.
 */
export function refusal(error: Error): Error {
  const json = error.message.indexOf("{");
  if (json < 0) return error;
  let body: { error?: { code?: string; message?: string; details?: { limit?: string } } };
  try {
    body = JSON.parse(error.message.slice(json));
  } catch {
    return error;
  }
  if (body.error?.code !== "GUEST_LIMIT") return error;
  if (body.error.details?.limit === "visibility")
    return new Error(
      "This world belongs to this computer's guest (no account), and a guest's world exports for the web only while it is shared by link: run zero publish first, then zero export --web again. The export lasts as long as the share (zero login signs in to an account, whose worlds export with no such bound).",
    );
  if (body.error.details?.limit === "export_rate")
    return new Error(
      `${body.error.message ?? "Guests' worlds were exported too often recently"}. An export of a commit already exported is answered again at no cost: export the commit you have, or wait.`,
    );
  return new Error(body.error.message ?? error.message);
}

/** Ask for the world's web export and wait until it is ready, reporting its steps. */
export async function awaitExport(
  bearer: string,
  world: string,
  commit: string | undefined,
  log: (line: string) => void,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = Date.now,
): Promise<ExportView> {
  const cfg = { install_secret: bearer };
  let view: ExportView;
  try {
    view = await zmPost<ExportView>(cfg, `/v1/worlds/${world}/exports`, {
      target: "web",
      ...(commit ? { commit } : {}),
    });
  } catch (error) {
    throw refusal(error as Error);
  }
  log(
    view.state === "ready"
      ? `This commit's web export is already made (${view.commit_id.slice(0, 12)}).`
      : `Exporting commit ${view.commit_id.slice(0, 12)} for the web; the world is sealed for engine ${view.engine_commit.slice(0, 12)}.`,
  );
  const deadline = now() + EXPORT_WAIT_MS;
  let said = "";
  while (view.state === "queued" || view.state === "producing") {
    const step = `${view.stage} ${view.progress_pct}%`;
    if (step !== said) {
      log(`Export: ${step}`);
      said = step;
    }
    if (now() > deadline)
      throw new Error(
        `The export did not finish in ${EXPORT_WAIT_MS / 60000} minutes; run the command again to keep waiting for it.`,
      );
    await wait(POLL_MS);
    view = await zmGet<ExportView>(cfg, `/v1/worlds/${world}/exports/${view.id}`);
  }
  if (view.state !== "ready") throw new Error(failure(view));
  if (!view.download_url)
    throw new Error("The export is ready but ZeroMind named no download for it");
  return view;
}

/** Download the export's ZIP to `file`, checking it is the ZIP the export states. */
export async function downloadExport(
  view: ExportView,
  file: string,
  log: (line: string) => void,
): Promise<void> {
  log(`Downloading ${Math.ceil((view.size_bytes ?? 0) / 1048576)} MiB.`);
  // ZeroMind answers the signed link relative to its own address.
  const url = new URL(view.download_url!, issuer()).toString();
  const response = await request(url, {
    signal: AbortSignal.timeout(30 * 60 * 1000),
  });
  if (!response.ok || !response.body)
    throw new Error(`The export download answered ${response.status}`);
  await pipeline(
    Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
    createWriteStream(file, { flags: "wx" }),
  );
  if (view.zip_sha256) {
    const digest = createHash("sha256");
    await pipeline(createReadStream(file), digest);
    const got = digest.digest("hex");
    if (got !== view.zip_sha256)
      throw new Error(
        `The downloaded export is not the one ZeroMind made (sha-256 ${got}, expected ${view.zip_sha256})`,
      );
  }
}

export type FolderFile = { path: string; bytes: number };

/** Every file under `dir`, with its size, by its path relative to `dir` (forward slashes). */
export async function folderFiles(dir: string): Promise<FolderFile[]> {
  const out: FolderFile[] = [];
  const walk = async (at: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile())
        out.push({
          path: relative(dir, full).split(sep).join("/"),
          bytes: (await stat(full)).size,
        });
    }
  };
  await walk(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The files in publish order, in batches of at most `limit` bytes: a host
 * that takes one publish up to a size (ChatGPT Sites: 64 MiB) gets the
 * folder in that many publishes, each adding the next batch to what is live.
 * The host page and the small files go first, the large parts after them.
 */
export function publishBatches(files: FolderFile[], limit = PUBLISH_BATCH_BYTES): FolderFile[][] {
  const ordered = [...files].sort((a, b) => a.bytes - b.bytes || a.path.localeCompare(b.path));
  const batches: FolderFile[][] = [];
  let current: FolderFile[] = [];
  let size = 0;
  for (const f of ordered) {
    if (current.length > 0 && size + f.bytes > limit) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(f);
    size += f.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** What the agent is told to do with the folder. */
export function publishAdvice(dir: string, batches: FolderFile[][]): string {
  const mib = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;
  const lines = [
    `The folder ${dir} is a static website: publish it as it is on any static host and share the link; the game plays in a phone or desktop browser with no account.`,
    "It needs no special headers: on the first visit the page loads twice while it sets up.",
  ];
  if (batches.length > 1) {
    lines.push(
      `A host that takes at most 64 MiB in one publish (ChatGPT Sites) gets it in ${batches.length} publishes, each adding these files to what is already live:`,
    );
    batches.forEach((batch, i) => {
      const bytes = batch.reduce((n, f) => n + f.bytes, 0);
      const names =
        batch.length > 6 ? `${batch.length} files` : batch.map((f) => f.path).join(", ");
      lines.push(`  ${i + 1}. ${mib(bytes)}: ${names}`);
    });
    lines.push("The game plays once the last publish is live.");
  }
  return lines.join("\n");
}

/** Who asks for the export, and of which world. */
export type ExportCaller = { bearer: string; world: string; guest: boolean };

/**
 * The caller of an export: the guest's session for the world of the engine
 * `zero new` started here with no sign-in (the world is the guest's), else
 * this CLI's signed-in agent for `world` or the world its engine in
 * ZeroMind is connected to.
 */
export async function exportCaller(
  world: string | undefined,
  connectedWorld: () => Promise<string>,
): Promise<ExportCaller> {
  const { chooseLocalEngine, engineFlag } = await import("./local-engine.js");
  const local = chooseLocalEngine();
  if (local?.world && (world === undefined || world === local.world)) {
    const { storedGuest } = await import("./guest.js");
    const guest = storedGuest();
    if (!guest)
      throw new Error(
        "This engine's world belongs to a guest this CLI no longer holds, so it cannot be exported from here.",
      );
    return { bearer: guest.session_token, world: local.world, guest: true };
  }
  if (local && world === undefined)
    throw new Error(
      `The local engine "${local.name}" runs with a world on this computer only, so there is nothing in ZeroMind to export. zero close ${engineFlag(local.name)} stops it; then zero new "<name>" with no --offline makes a world in ZeroMind (as this computer's guest when nobody signed in), which zero publish shares and zero export --web writes out.`,
    );
  const { cliBearer } = await import("./cli-agent.js");
  const bearer = await cliBearer();
  return { bearer, world: world ?? (await connectedWorld()), guest: false };
}

/** Run `zero export` with `args` after the command name. */
export async function runExportCli(
  args: string[],
  connectedWorld: () => Promise<string>,
): Promise<void> {
  const log = (line: string) => process.stderr.write(line + "\n");
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(EXPORT_HELP);
    return;
  }
  const options = parseExport(args);
  const dir = resolve(options.dir);
  if (existsSync(dir) && (await readdir(dir)).length > 0)
    throw new Error(`${dir} is not empty: zero export writes into a new or empty folder`);
  const { bearer, world, guest } = await exportCaller(options.world, connectedWorld);
  const view = await awaitExport(bearer, world, options.commit, log);
  const stage = await mkdtemp(join(tmpdir(), "zero-export-"));
  try {
    const zip = join(stage, "export.zip");
    await downloadExport(view, zip, log);
    await mkdir(dir, { recursive: true });
    const { unzip } = await import("./engine-install.js");
    await unzip(zip, dir, "Export archive");
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  const files = await folderFiles(dir);
  const batches = publishBatches(files);
  const bytes = files.reduce((n, f) => n + f.bytes, 0);
  process.stdout.write(
    JSON.stringify(
      {
        dir,
        world,
        commit: view.commit_id,
        engine: view.engine_commit,
        files: files.length,
        bytes,
        largest_file_bytes: Math.max(...files.map((f) => f.bytes)),
        publish_batches: batches.map((b) => b.map((f) => f.path)),
      },
      null,
      2,
    ) + "\n",
  );
  log(publishAdvice(dir, batches));
  if (guest)
    log(
      "Made from this computer's guest world: the export stays downloadable while the world is shared by link; the folder you wrote is yours to host for as long as you like.",
    );
}
