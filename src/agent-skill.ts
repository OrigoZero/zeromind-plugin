// `zero agent --skill`: the Zero skill an agent saves on its own platform, so a
// later "Make a game with Zero Engine: <idea>" needs no address. One file,
// `agent-skill/zero-engine/SKILL.md`, is the source: this command prints it, and
// the release renders it into the ChatGPT and Grok Build plugins and the
// /agents.md section (`tools/render-agent-plugins.mjs`).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The skill's name, as its frontmatter and every plugin that carries it name it. */
export const AGENT_SKILL_NAME = "zero-engine";

/** The skill's source, relative to the package root. */
export const AGENT_SKILL_PATH = `agent-skill/${AGENT_SKILL_NAME}/SKILL.md`;

export const AGENT_HELP = `zero agent --skill                        print the Zero skill (SKILL.md) to save on your platform, so the
                                         next "Make a game with Zero Engine: <idea>" needs no address
`;

/** The skill as the package ships it. */
export function loadAgentSkill(): string {
  const path = fileURLToPath(new URL(`../${AGENT_SKILL_PATH}`, import.meta.url));
  if (!existsSync(path)) throw new Error(`The Zero skill is missing from this install (${path}).`);
  return readFileSync(path, "utf8");
}

export function runAgentCli(args: string[], out: (text: string) => void): void {
  if (args.length === 1 && args[0] === "--skill") {
    out(loadAgentSkill());
    return;
  }
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    out(AGENT_HELP);
    return;
  }
  throw new Error(`Usage: zero agent --skill`);
}
