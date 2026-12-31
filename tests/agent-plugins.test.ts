import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { AGENT_SKILL_NAME, AGENT_SKILL_PATH } from "../src/agent-skill";
import {
  AGENTS_MD_SECTION,
  CHATGPT_DIR,
  CHATGPT_ZIP_ENTRIES,
  GROK_DIR,
  LOGO_PATH,
  agentsMdSection,
  grokCatalogEntry,
  renderAgentPlugins,
} from "../src/agent-plugins";
import { REMOTE_HELP } from "../src/cli-remote";

// The Zero skill has one source. `zero agent --skill` prints it, and the
// ChatGPT plugin, the Grok Build plugin and the /agents.md section are rendered
// from it; this suite holds each of them to that source and to the limits the
// directory that lists it sets.

const repoRoot = join(__dirname, "..");
type Json = Record<string, unknown>;
const text = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");
const json = (rel: string): Json => JSON.parse(text(rel)) as Json;
const skill = text(AGENT_SKILL_PATH);

const zero = (...args: string[]) =>
  spawnSync(process.execPath, [join(repoRoot, "dist/index.js"), ...args], { encoding: "utf8" });

/** Every file under `dir`, relative to it. */
const files = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const child = join(abs, name);
      if (statSync(child).isDirectory()) walk(child);
      else out.push(relative(join(repoRoot, dir), child));
    }
  };
  walk(join(repoRoot, dir));
  return out;
};

const frontmatter = (body: string): Json => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(body);
  return match ? (parseYaml(match[1]) as Json) : {};
};

/** A PNG's width and height, from its IHDR chunk. */
const pngSize = (png: Buffer): { width: number; height: number } => {
  expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
};

describe("zero agent --skill", () => {
  it("prints the skill source, byte for byte, and nothing else", () => {
    const result = zero("agent", "--skill");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(skill);
    expect(result.stderr).toBe("");
  });

  it("answers its usage with no flag, and refuses another one", () => {
    const usage = zero("agent");
    expect(usage.status).toBe(0);
    expect(usage.stdout).toContain("zero agent --skill");
    const wrong = zero("agent", "--skills");
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain("Usage: zero agent --skill");
  });

  it("is in zero --help", () => {
    expect(REMOTE_HELP).toContain("zero agent --skill");
  });

  it("ships in the npm package", () => {
    expect(json("package.json").files).toContain("agent-skill/");
  });
});

describe("the skill source", () => {
  const keys = frontmatter(skill);

  it("has the frontmatter every host reads: a name matching its folder, and a description", () => {
    expect(keys.name).toBe(AGENT_SKILL_NAME);
    expect(AGENT_SKILL_PATH).toBe(`agent-skill/${AGENT_SKILL_NAME}/SKILL.md`);
    expect(String(keys.name)).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    const description = String(keys.description ?? "");
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).toMatch(/Zero Engine/);
  });

  it("names only commands this CLI has", () => {
    const named = new Set(
      [...skill.matchAll(/(?:`|^)zero ([a-z][a-z-]*)/gm)].map((match) => match[1]),
    );
    expect(named.size).toBeGreaterThan(10);
    for (const command of named) {
      const listed = new RegExp(`zero (?:--context <agent> )?${command}\\b`);
      expect(REMOTE_HELP, `zero ${command}`).toMatch(listed);
    }
  });

  it("ends by telling the agent to keep the skill, and where to print it again", () => {
    const sections = skill.split(/^## /m);
    const last = sections[sections.length - 1];
    expect(last.startsWith("Keep Zero for next time")).toBe(true);
    expect(last).toContain("zero agent --skill");
    expect(last).toContain("https://origozero.ai/agents.md");
  });

  it("shows the picture and shares both links", () => {
    expect(skill).toContain("zero capture -o shot.png");
    expect(skill).toContain("attach `shot.png`");
    expect(skill).toContain("zero publish");
    expect(skill).toMatch(/play link/);
    expect(skill).toMatch(/claim link/);
  });
});

describe("the rendered plugins", () => {
  const rendered = renderAgentPlugins({
    skill,
    logo: readFileSync(join(repoRoot, LOGO_PATH)),
    version: String(json("package.json").version),
  });

  it("are on disk as the source renders them (node tools/render-agent-plugins.mjs)", () => {
    for (const [path, body] of rendered) {
      expect(existsSync(join(repoRoot, path)), `${path} is missing`).toBe(true);
      const want = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
      expect(readFileSync(join(repoRoot, path)).equals(want), `${path} is out of date`).toBe(true);
    }
  });

  it("hold nothing besides what is rendered and a README", () => {
    for (const dir of [CHATGPT_DIR, GROK_DIR]) {
      for (const file of files(dir)) {
        if (file === "README.md") continue;
        expect(rendered.has(`${dir}/${file}`), `${dir}/${file} is not rendered`).toBe(true);
      }
    }
  });
});

describe("the ChatGPT plugin", () => {
  const manifest = json(`${CHATGPT_DIR}/plugin.json`);
  const openai = (manifest.extensions as Json)["com.openai"] as Json;
  const listing = openai.interface as Json;

  it("is an Agent Plugins package with a stable kebab-case name", () => {
    expect(manifest.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(String(manifest.name)).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(String(manifest.name).length).toBeLessThanOrEqual(64);
    expect(manifest.version).toBe(json("package.json").version);
    expect(String(manifest.description).length).toBeLessThanOrEqual(4000);
    expect((manifest.keywords as string[]).length).toBeLessThanOrEqual(25);
  });

  it("is skills only: one skill, no MCP server, no hooks, no apps", () => {
    expect(files(`${CHATGPT_DIR}/skills`)).toEqual([`${AGENT_SKILL_NAME}/SKILL.md`]);
    expect(existsSync(join(repoRoot, CHATGPT_DIR, "mcp.json"))).toBe(false);
    expect(existsSync(join(repoRoot, CHATGPT_DIR, ".mcp.json"))).toBe(false);
    expect(existsSync(join(repoRoot, CHATGPT_DIR, "hooks"))).toBe(false);
    expect(Object.keys(openai).sort()).toEqual(["interface", "publication"]);
    expect(manifest.mcpServers).toBeUndefined();
    expect(manifest.skills).toBeUndefined();
  });

  it("keeps the listing inside the directory's limits", () => {
    expect(String(listing.displayName).length).toBeLessThanOrEqual(30);
    expect(String(listing.shortDescription).length).toBeLessThanOrEqual(30);
    expect(String(listing.longDescription).length).toBeLessThanOrEqual(4000);
    expect(String(listing.developerName).length).toBeLessThanOrEqual(80);
    expect(String(listing.category).length).toBeGreaterThan(0);
    const capabilities = listing.capabilities as string[];
    expect(capabilities.length).toBeLessThanOrEqual(20);
    for (const c of capabilities) expect(c.length).toBeLessThanOrEqual(120);
    const prompts = listing.defaultPrompt as string[];
    expect(prompts.length).toBeLessThanOrEqual(3);
    expect(new Set(prompts).size).toBe(prompts.length);
    for (const p of prompts) {
      expect(p.length).toBeLessThanOrEqual(128);
      expect(p).not.toContain("@");
    }
    for (const field of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) {
      expect(String(listing[field]), field).toMatch(/^https:\/\/[^@\s]+$/);
    }
    expect(String(listing.brandColor)).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });

  it("lists a square icon of at least 48 pixels that the ZIP carries", () => {
    for (const field of ["logo", "composerIcon"]) {
      const path = String(listing[field]);
      expect(path.startsWith("./assets/"), `${field} = ${path}`).toBe(true);
      const png = readFileSync(join(repoRoot, CHATGPT_DIR, path));
      expect(png.length).toBeLessThanOrEqual(5 * 1024 * 1024);
      const { width, height } = pngSize(png);
      expect(width).toBe(height);
      expect(width).toBeGreaterThanOrEqual(48);
    }
    expect(CHATGPT_ZIP_ENTRIES).toEqual(["plugin.json", "skills", "assets"]);
  });

  it("is zipped and attached to each release by tools/ci.sh, with the Grok entry beside it", () => {
    const publish = text("tools/ci.sh");
    expect(publish).toContain("node tools/render-agent-plugins.mjs --check");
    const zip = /\(cd ([^ ]+) && zip -r -X "([^"]+)" ([^)]+)\)/.exec(publish);
    expect(zip, "tools/ci.sh zips the ChatGPT plugin").not.toBeNull();
    const [, dir, archive, entries] = zip!;
    expect(dir).toBe(CHATGPT_DIR);
    expect(archive).toBe("/work/out/zero-engine-chatgpt-plugin-$version.zip");
    expect(entries.trim().split(/\s+/)).toEqual(CHATGPT_ZIP_ENTRIES);
    expect(publish).toContain(
      'node tools/render-agent-plugins.mjs --grok-entry "$(git rev-parse HEAD)" > /work/out/zero-engine-grok-entry.json',
    );
    // Both the upload to an existing release and the release it creates carry every file.
    const attach = [...publish.matchAll(/gh release (?:upload|create) [^\n]*/g)].map(([line]) => line);
    expect(attach.length).toBe(2);
    for (const line of attach) expect(line).toContain('"${assets[@]}"');
    const assets = /local assets=\(([^)]*)\)/.exec(publish)?.[1];
    for (const file of [
      '"zero-cli-$version.tgz"',
      " zero-cli.tgz",
      "dist.json",
      '"zero-engine-chatgpt-plugin-$version.zip"',
      "zero-engine-grok-entry.json",
    ])
      expect(assets).toContain(file);
  });
});

describe("the Grok Build plugin", () => {
  it("names itself as the catalog entry does, and serves zero mcp over stdio", () => {
    const manifest = json(`${GROK_DIR}/.grok-plugin/plugin.json`);
    expect(manifest.name).toBe(AGENT_SKILL_NAME);
    expect(manifest.version).toBe(json("package.json").version);
    expect(json(`${GROK_DIR}/.mcp.json`)).toEqual({
      mcpServers: { zero: { command: "zero", args: ["mcp"] } },
    });
    expect(files(`${GROK_DIR}/skills`)).toEqual([`${AGENT_SKILL_NAME}/SKILL.md`]);
    expect(existsSync(join(repoRoot, GROK_DIR, "README.md"))).toBe(true);
  });

  it("renders a catalog entry xAI's validator takes, pinned to a full commit", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const entry = grokCatalogEntry(sha);
    expect(entry.name).toBe(AGENT_SKILL_NAME);
    const source = entry.source as Json;
    expect(source).toEqual({
      source: "url",
      url: "https://github.com/OrigoZero/zeromind-plugin.git",
      sha,
      path: GROK_DIR,
    });
    const path = String(source.path);
    expect(path.startsWith("/") || path.includes("\\")).toBe(false);
    expect(path.split("/").some((part) => part === ".." || part === "")).toBe(false);
    expect(existsSync(join(repoRoot, path, ".grok-plugin/plugin.json"))).toBe(true);
    expect(entry.homepage).toMatch(/^https:\/\//);
    expect(String(entry.description).length).toBeGreaterThan(0);
    expect(() => grokCatalogEntry("main")).toThrow(/full commit/);
    expect(() => grokCatalogEntry(sha.slice(0, 12))).toThrow(/full commit/);
  });
});

describe("the /agents.md section", () => {
  it("ends the guide by telling the agent to save the skill zero agent --skill prints", () => {
    const section = text(AGENTS_MD_SECTION);
    expect(section).toBe(agentsMdSection(skill));
    expect(section.startsWith("## Keep Zero for next time\n")).toBe(true);
    expect(section).toContain("zero agent --skill > SKILL.md");
    expect(section).toContain(`a skill named \`${AGENT_SKILL_NAME}\``);
    expect(section).toContain("note or memory");
    // origozero.ai holds /agents.md under 8 KB; this section is a small part of it.
    expect(Buffer.byteLength(section)).toBeLessThan(1024);
  });
});
