// The Authorization header of the plugin's `zeromind` server, read from this
// computer's ZeroMind sign-in each time Claude Code connects (`headersHelper`
// in .mcp.json), and again after a 401. No copy of the secret is kept, so
// linking the computer again, from the CLI or the engine, takes effect on the
// next connection. Claude Code keeps variables that look like credentials from
// a plugin's helper, so what `env` in its settings holds (the copy earlier CLIs
// made, or one for a sign-in kept elsewhere) is read there. With no sign-in here it names no header, and Claude Code
// signs in through the browser (`/mcp`).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The folder the CLI and the Zero engine keep the sign-in in. */
function configDir(env = process.env, platform = process.platform) {
  if (env.ZEROMIND_CONFIG_DIR) return env.ZEROMIND_CONFIG_DIR;
  if (platform === "win32")
    return join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "zero");
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "zero");
}

/** The secret of the install `session.json` holds, once a person approved it. */
function linkedSecret(dir) {
  let session;
  try {
    session = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
  } catch {
    return undefined;
  }
  const token = session?.session_token;
  const secret = session?.install_secret ?? (token?.startsWith("ins_sec_") ? token : undefined);
  // `user_id` names the approved agent in a file from before `install_user_id`,
  // and the person whose own session stands beside an install the CLI registered.
  const beside = token && token !== secret && session.install_name === "zero-cli";
  const approved = session?.install_user_id ?? (beside ? undefined : session?.user_id);
  return approved ? secret : undefined;
}

/** The copy in Claude Code's own settings. */
function settingsSecret() {
  try {
    const settings = JSON.parse(readFileSync(join(homedir(), ".claude", "settings.json"), "utf8"));
    return settings?.env?.ZEROMIND_INSTALL_SECRET;
  } catch {
    return undefined;
  }
}

const secret = linkedSecret(configDir()) ?? settingsSecret();
process.stdout.write(JSON.stringify(secret ? { Authorization: `Bearer ${secret}` } : {}));
