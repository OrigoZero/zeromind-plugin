// `zero preview`: a page on a port that shows the newest captures and clips
// in a folder, refreshed as the agent adds more, for the platforms that show
// a port to the person (Codex HTTP previews, Cursor's forwarded ports, a
// Devin or Replit preview URL).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createReadStream, readdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";

/** The media a preview shows, by extension, with the type each is served as. */
export const PREVIEW_TYPES: Record<string, { type: string; kind: "image" | "video" }> = {
  ".png": { type: "image/png", kind: "image" },
  ".jpg": { type: "image/jpeg", kind: "image" },
  ".jpeg": { type: "image/jpeg", kind: "image" },
  ".webp": { type: "image/webp", kind: "image" },
  ".gif": { type: "image/gif", kind: "image" },
  ".mp4": { type: "video/mp4", kind: "video" },
  ".webm": { type: "video/webm", kind: "video" },
};

export const PREVIEW_HELP = `zero preview [--port <n>] [--host <address>] [--dir <folder>]
                                          serve a page of the newest captures and clips in a folder (this one when
                                          not given) on a port (8080), refreshed as new ones land; --host 0.0.0.0
                                          serves other machines too. It runs until stopped (Ctrl-C).
`;

export type PreviewOptions = { port: number; host: string; dir: string };

export function parsePreview(args: string[]): PreviewOptions {
  const options: PreviewOptions = { port: 8080, host: "127.0.0.1", dir: "." };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} requires a value`);
      return v;
    };
    if (a === "--port") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1 || n > 65535)
        throw new Error("--port takes a port number from 1 to 65535");
      options.port = n;
    } else if (a === "--host") options.host = value();
    else if (a === "--dir") options.dir = value();
    else
      throw new Error(
        `Unexpected argument: ${a}\nUsage: zero preview [--port <n>] [--host <address>] [--dir <folder>]`,
      );
  }
  const dir = resolve(options.dir);
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    /* Reported below. */
  }
  if (!isDir) throw new Error(`--dir names no folder: ${dir}`);
  return { ...options, dir };
}

export type PreviewFile = {
  name: string;
  kind: "image" | "video";
  bytes: number;
  modified: number;
};

/** The captures and clips in `dir`, newest first. */
export function previewFiles(dir: string): PreviewFile[] {
  const files: PreviewFile[] = [];
  for (const name of readdirSync(dir)) {
    const media = PREVIEW_TYPES[extname(name).toLowerCase()];
    if (!media) continue;
    try {
      const stat = statSync(join(dir, name));
      if (stat.isFile())
        files.push({ name, kind: media.kind, bytes: stat.size, modified: stat.mtimeMs });
    } catch {
      /* Removed while listed. */
    }
  }
  return files.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zero preview</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f6f4; --fg: #1c1c1a; --muted: #6b6b66; --card: #ffffff; --line: #e2e2dc; }
  @media (prefers-color-scheme: dark) { :root { --bg: #151514; --fg: #ececea; --muted: #9a9a94; --card: #1f1f1d; --line: #2e2e2b; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { padding: 16px; border-bottom: 1px solid var(--line); display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; }
  h1 { font-size: 17px; margin: 0; }
  #status { color: var(--muted); font-size: 13px; }
  main { padding: 16px; display: grid; gap: 16px; grid-template-columns: repeat(auto-fill, minmax(min(100%, 360px), 1fr)); }
  figure { margin: 0; background: var(--card); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
  figure.newest { grid-column: 1 / -1; }
  img, video { display: block; width: 100%; height: auto; background: #000; }
  figcaption { padding: 8px 12px; font-size: 13px; color: var(--muted); display: flex; justify-content: space-between; gap: 8px; }
  figcaption a { color: inherit; overflow-wrap: anywhere; }
  .empty { color: var(--muted); padding: 32px 16px; }
</style>
</head>
<body>
<header><h1>Zero preview</h1><span id="status">Loading...</span></header>
<main id="gallery"></main>
<script>
  const gallery = document.getElementById("gallery");
  const status = document.getElementById("status");
  let shown = "";
  function card(file, newest) {
    const figure = document.createElement("figure");
    if (newest) figure.className = "newest";
    const url = "files/" + encodeURIComponent(file.name) + "?v=" + file.modified;
    const media = document.createElement(file.kind === "video" ? "video" : "img");
    media.src = url;
    if (file.kind === "video") { media.controls = true; media.loop = true; media.muted = true; media.playsInline = true; if (newest) media.autoplay = true; }
    else media.alt = file.name;
    const caption = document.createElement("figcaption");
    const link = document.createElement("a");
    link.href = url; link.textContent = file.name;
    const when = document.createElement("span");
    when.textContent = new Date(file.modified).toLocaleTimeString();
    caption.append(link, when);
    figure.append(media, caption);
    return figure;
  }
  async function refresh() {
    try {
      const files = await (await fetch("files.json", { cache: "no-store" })).json();
      const key = JSON.stringify(files.map((f) => [f.name, f.modified]));
      status.textContent = files.length + " file" + (files.length === 1 ? "" : "s") + ", checked " + new Date().toLocaleTimeString();
      if (key === shown) return;
      shown = key;
      gallery.replaceChildren(...files.map((f, i) => card(f, i === 0)));
      if (files.length === 0) {
        const empty = document.createElement("p");
        empty.className = "empty";
        empty.textContent = "No captures or clips yet. zero capture -o shot.png and zero record -o clip.mp4 add them here.";
        gallery.append(empty);
      }
    } catch (error) {
      status.textContent = "The preview server does not answer.";
    }
  }
  refresh();
  setInterval(refresh, 3000);
</script>
</body>
</html>
`;

/** Serve `dir`'s media file `name`, honouring a byte range so a clip can seek. */
function serveFile(
  dir: string,
  name: string,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const media = PREVIEW_TYPES[extname(name).toLowerCase()];
  // Only a file the folder lists by that name: no path reaches outside it.
  const file = media && previewFiles(dir).find((f) => f.name === name);
  if (!media || !file) {
    response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
    return;
  }
  const path = join(dir, name);
  const size = file.bytes;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
  if (range && size > 0) {
    let start = range[1] === "" ? size - Number(range[2]) : Number(range[1]);
    let end = range[1] === "" || range[2] === "" ? size - 1 : Number(range[2]);
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) {
      response.writeHead(416, { "content-range": `bytes */${size}` }).end();
      return;
    }
    response.writeHead(206, {
      "content-type": media.type,
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${size}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    createReadStream(path, { start, end }).pipe(response);
    return;
  }
  response.writeHead(200, {
    "content-type": media.type,
    "content-length": size,
    "accept-ranges": "bytes",
    "cache-control": "no-store",
  });
  createReadStream(path).pipe(response);
}

/** Start the preview server; resolves once it listens. */
export function startPreview(options: PreviewOptions): Promise<Server> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://preview");
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      response
        .writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
        .end(PAGE);
    } else if (url.pathname === "/files.json") {
      response
        .writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
        .end(JSON.stringify(previewFiles(options.dir)));
    } else if (url.pathname.startsWith("/files/")) {
      let name: string;
      try {
        name = decodeURIComponent(url.pathname.slice("/files/".length));
      } catch {
        response.writeHead(400).end();
        return;
      }
      serveFile(options.dir, name, request, response);
    } else response.writeHead(404, { "content-type": "text/plain" }).end("Not found");
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      reject(
        error.code === "EADDRINUSE"
          ? new Error(`Port ${options.port} is taken on ${options.host}; name another with --port`)
          : error,
      ),
    );
    server.listen(options.port, options.host, () => resolvePromise(server));
  });
}

/** `zero preview`: serve until the process is stopped. */
export async function runPreviewCli(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(PREVIEW_HELP);
    return;
  }
  const options = parsePreview(args);
  await startPreview(options);
  const shown = options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;
  process.stdout.write(`http://${shown.includes(":") ? `[${shown}]` : shown}:${options.port}/\n`);
  process.stderr.write(
    `Serving the captures and clips in ${options.dir}, newest first, until stopped (Ctrl-C). Open the port in your platform's preview, or send the person you work for its preview link.\n`,
  );
}
