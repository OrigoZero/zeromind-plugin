// The copies of this computer's install secret that live in other programs'
// files. A harness that reads no environment in its config holds the secret
// itself, and Claude Code holds it in its settings `env` for the entries that
// name the variable. A new link has a new secret, so these copies go stale;
// `refreshPastedSecrets` puts the current one in.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { request } from "./network.js";
import { remoteUrl, SECRET_ENV } from "./server-spec.js";
import { issuer } from "./zeromind-client.js";

const home = (...path: string[]): string => join(homedir(), ...path);

/** VS Code's per-user config directory, home to both Copilot's and Cline's settings. */
const vscodeUserDir = (): string => {
  if (platform() === "win32")
    return join(process.env.APPDATA ?? home("AppData/Roaming"), "Code/User");
  if (platform() === "darwin") return home("Library/Application Support/Code/User");
  return home(".config/Code/User");
};

/** The per-user config file `zeromind install` writes the secret into, by harness. */
export const harnessConfig = {
  cursor: () => home(".cursor/mcp.json"),
  codex: () => home(".codex/config.toml"),
  gemini: () => home(".gemini/settings.json"),
  opencode: () => home(".config/opencode/opencode.jsonc"),
  cline: () =>
    join(
      vscodeUserDir(),
      "globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
    ),
  continue: () => home(".continue/config.yaml"),
  windsurf: () => home(".codeium/windsurf/mcp_config.json"),
  zed: () => home(".config/zed/settings.json"),
  copilot: () => join(vscodeUserDir(), "settings.json"),
  goose: () => home(".config/goose/config.yaml"),
  amp: () => home(".config/amp/settings.json"),
  hermes: () => home(".hermes/config.yaml"),
};

export const claudeSettingsPath = (): string => home(".claude/settings.json");

/** A file that holds the install secret belongs to its owner alone. */
export const restrictToOwner = (path: string): void => {
  if (platform() === "win32") return;
  try {
    chmodSync(path, 0o600);
  } catch {
    // The harness may hold the file open; the entry is written either way.
  }
};

type Settings = Record<string, unknown> & { env?: Record<string, string> };

const readSettings = (path: string): Settings => {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Settings;
  } catch {
    throw new Error(`${path} is not valid JSON; fix or move it, then run zeromind link again`);
  }
};

const writeSettings = (path: string, settings: Settings): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
};

/** Claude Code expands `${ZEROMIND_INSTALL_SECRET}` in an MCP entry from its settings `env`. */
export const writeClaudeEnv = (
  secret: string,
  path = claudeSettingsPath(),
): "written" | "updated" | "exists" => {
  const existed = existsSync(path);
  const settings = readSettings(path);
  const held = settings.env?.[SECRET_ENV] === secret;
  // Tightened before the secret goes in, so no moment leaves it readable by others.
  if (existed) restrictToOwner(path);
  if (held) return "exists";
  writeSettings(path, { ...settings, env: { ...settings.env, [SECRET_ENV]: secret } });
  return existed ? "updated" : "written";
};

/** Take the variable back out of Claude Code's settings when it holds the
 *  credential being revoked, the inverse of `writeClaudeEnv`. A different
 *  value belongs to something else and is left alone. */
export const clearClaudeEnv = (
  secret: string,
  path = claudeSettingsPath(),
): "removed" | "kept" | "absent" => {
  const { env, ...rest } = readSettings(path);
  if (env?.[SECRET_ENV] === undefined) return "absent";
  if (env[SECRET_ENV] !== secret) return "kept";
  const { [SECRET_ENV]: _revoked, ...kept } = env;
  writeSettings(path, Object.keys(kept).length ? { ...rest, env: kept } : rest);
  return "removed";
};

const readText = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

/**
 * Whether an MCP entry Claude Code holds names the variable: the one
 * `zeromind install claude` writes, or an installed plugin's from before the
 * plugin read the sign-in itself.
 */
const claudeReadsSecretEnv = (): boolean => {
  const named = (path: string) => readText(path).includes(`\${${SECRET_ENV}}`);
  if (named(home(".claude.json"))) return true;
  try {
    const { plugins } = JSON.parse(readText(home(".claude/plugins/installed_plugins.json"))) as {
      plugins: Record<string, Array<{ installPath?: string }>>;
    };
    return Object.entries(plugins).some(
      ([name, installs]) =>
        name.startsWith("zeromind@") &&
        installs.some((i) => i.installPath && named(join(i.installPath, ".mcp.json"))),
    );
  } catch {
    return false;
  }
};

/** Whether ZeroMind refuses `secret` now. A copy it still takes is another agent's, not a stale one. */
const refused = async (secret: string): Promise<boolean> => {
  try {
    const response = await request(`${issuer()}/v1/me`, {
      headers: { authorization: `Bearer ${secret}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel().catch(() => undefined);
    return response.status === 401;
  } catch {
    return false;
  }
};

/**
 * Put `secret` into every file on this computer that holds an earlier one
 * ZeroMind no longer takes: the harness configs `zeromind install` wrote, and
 * Claude Code's settings where an entry there reads the variable. Answers a
 * line for each file, for the person to read.
 */
export const refreshPastedSecrets = async (secret: string): Promise<string[]> => {
  const lines: string[] = [];
  const attempt = async (path: string, refresh: () => Promise<string | undefined>) => {
    try {
      const line = await refresh();
      if (line) lines.push(line);
    } catch (error) {
      lines.push(`Could not update ${path}: ${(error as Error).message}`);
    }
  };
  for (const [harness, file] of Object.entries(harnessConfig)) {
    const path = file();
    await attempt(path, async () => {
      const text = readText(path);
      // The entry `zeromind install` wrote names this service and one secret.
      const held = new Set(text.match(/ins_sec_[\w-]+/g));
      const [old] = held;
      if (held.size !== 1 || old === secret || !text.includes(remoteUrl())) return undefined;
      if (!(await refused(old))) return undefined;
      restrictToOwner(path);
      writeFileSync(path, text.replaceAll(old, secret));
      return `${harness}: updated the install secret in ${path} (restart it).`;
    });
  }
  const settings = claudeSettingsPath();
  await attempt(settings, async () => {
    const held = readSettings(settings).env?.[SECRET_ENV];
    if (held === undefined ? !claudeReadsSecretEnv() : held !== secret && !(await refused(held)))
      return undefined;
    if (writeClaudeEnv(secret) === "exists") return undefined;
    return `Claude Code: updated ${SECRET_ENV} in ${settings} (restart Claude Code).`;
  });
  return lines;
};
