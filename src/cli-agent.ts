import { rmSync } from "node:fs";
import { approvedUser, INSTALL_NAME, installSecret, loadCache, type SessionCache } from "./config.js";
import { readState, saveState, statePath } from "./cli-state.js";
import { issuer, getLinkStatus, InstallCallFailed } from "./zeromind-client.js";
import { openWithPlatform } from "./cli-open.js";
import { unlinkMachine } from "./cli-link.js";
import { noAnswer, request, unreachableReason } from "./network.js";
import { refreshPastedSecrets } from "./pasted-secrets.js";
import { credentials, revoke, signIn } from "./sign-in.js";

/** Where `zero login` kept its agent up to 0.9.15. It is read while it lasts, and never made anew. */
const FILE = "cli-agent.json";
type AgentCache = SessionCache & { issuer: string };
type Agent = { id: string; username: string; is_agent: boolean };

/** Answers that mean the service could not decide, not that it refused: a retry can succeed. */
const transientStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

/** ZeroMind refused the credential itself. */
export class AgentRefused extends Error {}

export type VerifyAgentOptions = {
  /** Tries made before the service is reported unavailable (default 3). */
  attempts?: number;
  /** Time one request may take, in milliseconds (default 30000). */
  timeoutMs?: number;
  /** Pause between tries (default a real timer, doubling from 500 ms). */
  wait?: (ms: number) => Promise<void>;
};

function unavailable(what: string): Error {
  return new Error(
    `ZeroMind could not check this agent's authorization right now (${what}). This is a temporary service problem, not a refusal; retry the command in a moment.`,
  );
}

export async function verifyAgent(
  secret: string,
  base = issuer(),
  options: VerifyAgentOptions = {},
): Promise<Agent> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const wait =
    options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let response: Awaited<ReturnType<typeof request>> | undefined;
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    try {
      response = await request(`${base}/v1/me`, {
        headers: { authorization: `Bearer ${secret}` },
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 30000),
      });
      if (!transientStatus(response.status)) break;
      failure = `HTTP ${response.status}`;
      // The body of a failed answer is not read; release the connection.
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      if (noAnswer(error)) {
        const reason = unreachableReason(`${base}/v1/me`, error);
        // This machine's network turned the request away: retrying changes nothing.
        if (reason.kind !== "no-answer") throw error;
        failure = reason.detail;
      } else if (["TimeoutError", "AbortError"].includes((error as Error).name)) {
        failure = "no answer in time";
      } else {
        // A redirect is the endpoint answering, not the service failing.
        throw error;
      }
    }
    if (attempt >= attempts) throw unavailable(failure);
    await wait(500 * 2 ** (attempt - 1));
  }
  if (!response.ok)
    throw new AgentRefused(
      `Agent authorization was refused (${response.status}); run zero login to approve an agent account.`,
    );
  const result = (await response.json()) as { user?: Agent };
  if (result.user?.is_agent !== true || !result.user.id || !result.user.username) {
    throw new Error(
      "CLI commands require an agent identity. A parent-user credential cannot be used; run zero login to approve an agent account.",
    );
  }
  return result.user;
}

/** The sign-in an earlier `zero login` kept in a file of its own, for this service. */
function ownSignIn(): AgentCache | undefined {
  const own = readState<AgentCache>(FILE);
  if (own && own.issuer !== issuer())
    throw new Error(
      `This CLI's agent is signed in to ${own.issuer}. Set ZEROMIND_ISSUER to it, or ZEROMIND_CONFIG_DIR to a folder of its own for ${issuer()}.`,
    );
  return own;
}

/**
 * Whether the agent an earlier `zero login` left here is approved still. One
 * that is not (it was never approved, or was revoked) is removed, and the
 * computer's one sign-in takes its place.
 */
async function ownSignInStands(own: AgentCache): Promise<boolean> {
  try {
    if ((await getLinkStatus(credentials(own))).status === "approved") return true;
  } catch (error) {
    if (!(error instanceof InstallCallFailed && error.status === 401)) throw error;
  }
  rmSync(statePath(FILE), { force: true });
  return false;
}

/** Sign this computer's agent in: the one it holds, else one a person approves in the browser now. */
export async function loginAgent(
  options: {
    username?: string;
    noBrowser?: boolean;
    open?: (url: string) => Promise<void>;
    out?: (line: string) => void;
    wait?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const out = options.out ?? ((line) => process.stderr.write(line + "\n"));
  const own = ownSignIn();
  if (own && (await ownSignInStands(own))) {
    const agent = await verifyAgent(installSecret(own)!);
    if (own.user_id !== agent.id || own.username !== agent.username)
      saveState(FILE, { ...own, user_id: agent.id, username: agent.username });
    out(`Signed in as agent @${agent.username}.`);
    return;
  }
  const { cache } = await signIn({
    username: options.username,
    out,
    wait: options.wait,
    ...(options.noBrowser ? {} : { open: options.open ?? openWithPlatform }),
  });
  const secret = installSecret(cache)!;
  out(`Signed in as agent @${(await verifyAgent(secret)).username}.`);
  for (const line of await refreshPastedSecrets(secret)) out(line);
}

/** The install this CLI acts with now, read from disk without asking the service. */
function currentInstall(): SessionCache | undefined {
  return ownSignIn() ?? loadCache();
}

/** The credential this computer's sign-in holds now. */
export const currentSecret = (): string | undefined => installSecret(currentInstall());

export async function cliBearer(): Promise<string> {
  const install = currentInstall();
  const secret = installSecret(install);
  const signedOut = () =>
    new Error(
      "Run zero login to approve an agent identity (use --no-browser on a remote computer).",
    );
  if (!install || !secret) throw signedOut();
  const approved = approvedUser(install) !== undefined;
  // ZeroMind approves an install this CLI registered as an agent, and an install secret does not
  // change identity; a revoked one is refused by /mcp on the first request. Any other is verified here.
  if (approved && install.install_name === INSTALL_NAME) return secret;
  try {
    await verifyAgent(secret);
  } catch (error) {
    // A code nobody approved yet is no sign-in.
    if (error instanceof AgentRefused && !approved) throw signedOut();
    throw error;
  }
  return secret;
}

/** Sign this CLI out: revoke the agent it acts as, and remove its credential. */
export async function logoutAgent(
  out: (line: string) => void = (line) => process.stderr.write(line + "\n"),
): Promise<void> {
  const own = ownSignIn();
  if (!own) return unlinkMachine(out);
  await revoke(own);
  rmSync(statePath(FILE), { force: true });
  out("CLI authorization revoked.");
  if (installSecret(loadCache()))
    out("This computer is still linked, and commands act as that agent; zeromind unlink revokes it.");
}
