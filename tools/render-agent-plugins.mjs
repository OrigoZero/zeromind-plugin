// Renders the Zero skill into the ChatGPT plugin, the Grok Build plugin and the
// /agents.md section (src/agent-plugins.ts). Run after `npm run build`:
//   node tools/render-agent-plugins.mjs              write the rendered files
//   node tools/render-agent-plugins.mjs --check      fail when a rendered file is out of date
//   node tools/render-agent-plugins.mjs --grok-entry <sha>
//                                                    print the xAI catalog entry pinned to <sha>
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RENDER_INPUTS, grokCatalogEntry, renderAgentPlugins } from "../dist/agent-plugins.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

if (args[0] === "--grok-entry") {
  process.stdout.write(JSON.stringify(grokCatalogEntry(args[1] ?? ""), null, 2) + "\n");
  process.exit(0);
}
if (args.length > 1 || (args.length === 1 && args[0] !== "--check")) {
  process.stderr.write(
    "Usage: node tools/render-agent-plugins.mjs [--check | --grok-entry <sha>]\n",
  );
  process.exit(2);
}

const rendered = renderAgentPlugins({
  skill: readFileSync(join(root, RENDER_INPUTS.skill), "utf8"),
  logo: readFileSync(join(root, RENDER_INPUTS.logo)),
  version: JSON.parse(readFileSync(join(root, RENDER_INPUTS.version), "utf8")).version,
});

const stale = [];
for (const [path, body] of rendered) {
  const abs = join(root, path);
  const want = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  if (existsSync(abs) && readFileSync(abs).equals(want)) continue;
  stale.push(path);
  if (args[0] !== "--check") {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, want);
  }
}
if (args[0] === "--check") {
  if (stale.length) {
    process.stderr.write(
      `Out of date (run node tools/render-agent-plugins.mjs): ${stale.join(", ")}\n`,
    );
    process.exit(1);
  }
  process.stdout.write(`${rendered.size} rendered files are current\n`);
} else {
  process.stdout.write(stale.length ? `wrote ${stale.join(", ")}\n` : "nothing to write\n");
}
