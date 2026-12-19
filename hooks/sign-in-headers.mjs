// The Authorization header of the plugin's `zeromind` server, read from this
// computer's ZeroMind sign-in each time Claude Code connects (`headersHelper`
// in .mcp.json), and again after a 401. No copy of the secret is kept, so
// linking the computer again, from the CLI or the engine, takes effect on the
// next connection. Claude Code keeps variables that look like credentials from
// a plugin's helper, so what `env` in its settings holds (the copy earlier CLIs
// made, or one for a sign-in kept elsewhere) is read there. With no sign-in here
// it names no header, and Claude Code signs in through the browser (`/mcp`).
import { signInSecret } from "./sign-in.mjs";

const secret = signInSecret();
process.stdout.write(JSON.stringify(secret ? { Authorization: `Bearer ${secret}` } : {}));
