// One release of the CLI and the channels that carry it.
//
//   node tools/release.mjs manifest <archive> <version> <address>
//       print the release's manifest (dist.json) for the archive at that address
//   node tools/release.mjs formula <dist.json> <zero.rb>
//       write the release into the Homebrew formula
//   node tools/release.mjs channels <zero.rb>
//       compare every install channel with the newest release, and fail when one
//       lags that a release of ours moves
//
// Run through tools/ci.sh. Only Node is needed, and no credential.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const RELEASES = "https://github.com/OrigoZero/zeromind-plugin/releases";
const NPM_NAMES = ["@origozero/zeromind", "@origozero/zero"];

/** Why npm may lag without failing the check: a publish there needs a token only its owner can make. */
export const NPM_HELD =
  "npm takes no publish of ours until its token is replaced (https://github.com/OrigoZero/zeromind-plugin/issues/93)";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The manifest of the release `version`, whose `archive` (its bytes) is served at `url`. */
export function manifest(archive, version, url, engines) {
  const node = /^>=(\d+)$/.exec(engines?.node ?? "")?.[1];
  if (!node) throw new Error(`package.json's engines.node (${engines?.node}) names no lowest Node major`);
  return { version, url, sha256: sha256(archive), node };
}

/** The formula with the release's address and checksum in place of its own. */
export function renderFormula(formula, release) {
  let text = formula;
  for (const [key, value] of [["url", release.url], ["sha256", release.sha256]]) {
    const line = new RegExp(`^(  ${key} )"[^"\\n]*"$`, "gm");
    const found = text.match(line)?.length ?? 0;
    if (found !== 1) throw new Error(`the formula has ${found} \`${key}\` lines, not one`);
    text = text.replace(line, (_, before) => `${before}"${value}"`);
  }
  return text;
}

/** Each channel beside the newest release: `{ newest, channels: [{ name, has, ok, held? }] }`. */
export async function channels(formula, get = fetch) {
  const read = async (url) => {
    const response = await get(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response;
  };
  const newest = await (await read(`${RELEASES}/latest/download/dist.json`)).json();
  const rows = [];
  const row = async (name, has, held) => {
    let found;
    try {
      found = await has();
    } catch (error) {
      found = `unreadable: ${error.cause?.message ?? error.message}`;
    }
    rows.push({ name, has: found, ok: found === newest.version, ...(held ? { held } : {}) });
  };
  const archive = async (url) => {
    const sum = sha256(Buffer.from(await (await read(url)).arrayBuffer()));
    return sum === newest.sha256 ? newest.version : `another archive (sha256 ${sum})`;
  };
  await row("the release's archive", () => archive(newest.url));
  await row("releases/latest zero-cli.tgz", () => archive(`${RELEASES}/latest/download/zero-cli.tgz`));
  await row("brew origozero/tap/zero", async () =>
    renderFormula(formula, newest) === formula
      ? newest.version
      : (/^ {2}url "[^"]*-(\d+\.\d+\.\d+)\.tgz"$/m.exec(formula)?.[1] ?? "no release"),
  );
  for (const name of NPM_NAMES)
    await row(
      `npm ${name}`,
      async () => {
        const url = `https://registry.npmjs.org/${name}/latest`;
        const response = await get(url, { signal: AbortSignal.timeout(30_000) });
        if (response.status === 404) return "nothing";
        if (!response.ok) throw new Error(`${url} answered ${response.status}`);
        return (await response.json()).version;
      },
      NPM_HELD,
    );
  return { newest: newest.version, channels: rows };
}

/** The report, a line a channel, and whether the check passes. */
export function report({ newest, channels: rows }) {
  const width = Math.max(...rows.map((r) => r.name.length));
  const lines = [`The newest release is ${newest}.`];
  for (const r of rows)
    lines.push(`${r.ok ? "ok  " : r.held ? "LAGS" : "FAIL"}  ${r.name.padEnd(width)}  has ${r.has}`);
  const lagging = rows.filter((r) => !r.ok);
  const failing = lagging.filter((r) => !r.held);
  for (const why of new Set(lagging.filter((r) => r.held).map((r) => r.held)))
    lines.push(`A known lag, which does not fail this check: ${why}.`);
  if (failing.length)
    lines.push(`Behind the newest release: ${failing.map((r) => r.name).join(", ")}. tools/ci.sh tap v${newest} moves the tap.`);
  return { text: lines.join("\n") + "\n", ok: failing.length === 0 };
}

async function main([command, ...args]) {
  if (command === "manifest" && args.length === 3) {
    const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const made = manifest(readFileSync(args[0]), args[1], args[2], engines);
    process.stdout.write(JSON.stringify(made, null, 2) + "\n");
  } else if (command === "formula" && args.length === 2) {
    const release = JSON.parse(readFileSync(args[0], "utf8"));
    writeFileSync(args[1], renderFormula(readFileSync(args[1], "utf8"), release));
  } else if (command === "channels" && args.length === 1) {
    const { text, ok } = report(await channels(readFileSync(args[0], "utf8")));
    process.stdout.write(text);
    if (!ok) process.exitCode = 1;
  } else {
    process.stderr.write("Usage: node tools/release.mjs manifest <archive> <version> <address> | formula <dist.json> <zero.rb> | channels <zero.rb>\n");
    process.exitCode = 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  await main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`error: ${error.cause?.message ?? error.message}\n`);
    process.exitCode = 1;
  });
