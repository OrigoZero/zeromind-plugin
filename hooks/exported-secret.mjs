// Tells a person whose only ZeroMind sign-in is an exported
// ZEROMIND_INSTALL_SECRET how the `zeromind` server gets it. Claude Code keeps
// variables that look like credentials from the program that names the
// server's header (sign-in-headers.mjs), and hands them to this SessionStart
// hook. The hook prints no secret and stores none; with a sign-in the plugin
// finds, or an entry of the person's own that names the variable, it is silent.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { signInSecret } from "./sign-in.mjs";

/** Whether an MCP entry of the person's own, for every folder or this one, names the variable. */
function entryNamesVariable() {
  return [join(homedir(), ".claude.json"), ".mcp.json"].some((path) => {
    try {
      return readFileSync(path, "utf8").includes("${ZEROMIND_INSTALL_SECRET}");
    } catch {
      return false;
    }
  });
}

if (process.env.ZEROMIND_INSTALL_SECRET && !signInSecret() && !entryNamesVariable()) {
  const url = `${process.env.ZEROMIND_ISSUER || "https://origozero.ai"}/mcp`;
  const where = process.platform === "win32" ? "in PowerShell" : "in a terminal";
  process.stdout.write(
    JSON.stringify({
      systemMessage:
        "ZeroMind is not signed in: Claude Code no longer passes the exported ZEROMIND_INSTALL_SECRET to the zeromind plugin. " +
        `To keep using it, run this once ${where}, then restart Claude Code:\n` +
        `claude mcp add --scope user --transport http zeromind ${url} --header 'Authorization: Bearer \${ZEROMIND_INSTALL_SECRET}'\n` +
        "Or unset the variable and sign in from /mcp.",
    }),
  );
}
