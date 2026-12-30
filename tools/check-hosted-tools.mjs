// Whether ZeroMind's `/mcp` still lists every tool this CLI calls by name.
//
//   node tools/check-hosted-tools.mjs           compare with the live list
//   node tools/check-hosted-tools.mjs --write   and keep that list as the one the tests' server answers with
//
// The list is the public server card, so no sign-in is needed. Run after a
// build. `ZEROMIND_ISSUER` names another ZeroMind.
import { readFileSync, writeFileSync } from "node:fs";
import { HOSTED_TOOLS } from "../dist/tool-names.js";

const KEPT = new URL("../tests/fixtures/hosted-tools.json", import.meta.url);
const issuer = (process.env.ZEROMIND_ISSUER || "https://origozero.ai").replace(/\/+$/, "");
const card = `${issuer}/.well-known/mcp/server-card.json`;

async function live() {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(card, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const names = (await response.json()).tools?.map((tool) => tool.name);
      if (!names?.length) throw new Error("it lists no tools");
      return names;
    } catch (error) {
      if (attempt === 4) throw new Error(`${card} could not be read: ${error.cause?.message ?? error.message}`);
      await new Promise((resolve) => setTimeout(resolve, 5_000 * attempt));
    }
  }
}

const listed = await live();
if (process.argv.includes("--write")) writeFileSync(KEPT, JSON.stringify([...listed].sort(), null, 2) + "\n");
const gone = HOSTED_TOOLS.filter((name) => !listed.includes(name));
if (gone.length) {
  console.error(
    `ZeroMind's /mcp does not list ${gone.join(", ")}, which this CLI calls: every command that does fails there with "unknown tool". Call what it lists instead (src/tool-names.ts), and keep its list with --write.`,
  );
  process.exit(1);
}
const kept = JSON.parse(readFileSync(KEPT, "utf8"));
const differs = [...kept.filter((name) => !listed.includes(name)), ...listed.filter((name) => !kept.includes(name))];
console.log(
  `ZeroMind's /mcp lists all ${HOSTED_TOOLS.length} tools this CLI calls${differs.length ? `. The kept list differs in ${differs.join(", ")}: --write renews it` : ""}.`,
);
