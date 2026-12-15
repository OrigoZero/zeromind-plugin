import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { parsePreview, previewFiles, startPreview } from "../src/cli-preview.js";

let dir: string | undefined;
let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise((resolve) => server!.close(resolve));
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function folder(): string {
  dir = mkdtempSync(join(tmpdir(), "zero-preview-"));
  writeFileSync(join(dir, "old.png"), "png");
  writeFileSync(join(dir, "clip.mp4"), "0123456789");
  writeFileSync(join(dir, "notes.txt"), "not shown");
  utimesSync(join(dir, "old.png"), new Date(1000), new Date(1000));
  return dir;
}

it("lists the captures and clips in the folder, newest first", () => {
  const files = previewFiles(folder());
  expect(files.map((f) => [f.name, f.kind])).toEqual([
    ["clip.mp4", "video"],
    ["old.png", "image"],
  ]);
});

it("reads its options and refuses a folder that is not there", () => {
  const options = parsePreview(["--port", "9000", "--dir", folder()]);
  expect(options).toMatchObject({ port: 9000, host: "127.0.0.1" });
  expect(() => parsePreview(["--port", "0"])).toThrow("--port");
  expect(() => parsePreview(["--dir", join(dir!, "missing")])).toThrow("names no folder");
});

it("serves the page, the list and the files, a range of a clip, and nothing outside the folder", async () => {
  const root = folder();
  server = await startPreview({ port: 0, host: "127.0.0.1", dir: root });
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const page = await fetch(`${base}/`);
  expect(page.headers.get("content-type")).toContain("text/html");
  expect(await page.text()).toContain("Zero preview");
  const list = (await (await fetch(`${base}/files.json`)).json()) as Array<{ name: string }>;
  expect(list.map((f) => f.name)).toEqual(["clip.mp4", "old.png"]);
  const part = await fetch(`${base}/files/clip.mp4`, { headers: { range: "bytes=2-5" } });
  expect(part.status).toBe(206);
  expect(part.headers.get("content-range")).toBe("bytes 2-5/10");
  expect(await part.text()).toBe("2345");
  expect((await fetch(`${base}/files/notes.txt`)).status).toBe(404);
  expect((await fetch(`${base}/files/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
});
