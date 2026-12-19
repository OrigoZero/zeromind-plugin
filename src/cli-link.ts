import { signIn, unlink } from "./sign-in.js";
import { approvedUser, installSecret, loadCache, type SessionCache } from "./config.js";
import { clearClaudeEnv, refreshPastedSecrets } from "./pasted-secrets.js";
import { SECRET_ENV } from "./server-spec.js";

/** Sign this machine in with a code a person approves, and hand a changed secret to the harnesses that hold a copy. */
export const linkMachine = async (opts: {
  username?: string;
  out: (line: string) => void;
  wait?: (ms: number) => Promise<void>;
}): Promise<SessionCache> => {
  const { cache, username, already } = await signIn(opts);
  const bot = username ? `@${username}` : "your bot";
  opts.out(
    already ? `Already linked: this machine acts as ${bot}.` : `Linked: this machine acts as ${bot}.`,
  );
  for (const line of await refreshPastedSecrets(installSecret(cache)!)) opts.out(line);
  return cache;
};

/** Revoke this machine's link, and take its secret out of the files that hold it. */
export const unlinkMachine = async (out: (line: string) => void): Promise<void> => {
  const cache = loadCache();
  const secret = installSecret(cache);
  if (!cache || !secret) {
    out("This machine holds no ZeroMind link.");
    return;
  }
  // The secret comes out of the file that holds it first, and a file
  // this cannot read is reported rather than thrown: an unlink that has
  // already revoked upstream must not report itself as failed, and a
  // second run would find no link left to clean up after.
  let claudeNote: string | undefined;
  try {
    if (clearClaudeEnv(secret) === "removed") {
      claudeNote = `Claude Code: removed ${SECRET_ENV} from ~/.claude/settings.json (restart Claude Code).`;
    }
  } catch (e) {
    claudeNote = `Claude Code: ${(e as Error).message}; ${SECRET_ENV} is still in it; remove that one line by hand.`;
  }
  const outcome = await unlink(cache);
  out(
    outcome === "revoked"
      ? "Unlinked: this machine holds no ZeroMind link."
      : "ZeroMind already held no such install; this machine's link is cleared.",
  );
  if (claudeNote) out(claudeNote);
  out(
    "The harness configs `zeromind install` wrote still hold the revoked secret and answer 401 until you link again, which puts the new one in.",
  );
};

const HELP = `zeromind link [--username <handle>]   link this machine to your ZeroMind account (once; on a linked machine it says who and stops)
zeromind status                      what this machine is linked as
zeromind unlink                      revoke this machine's link (unlink, then link, is how a machine is re-linked)
zeromind install <harness>           write the remote /mcp server entry into a harness (links first if needed)
zeromind upload <path> --world <w>   copy a file or folder into a world's engine VFS
zeromind open <world> [--play]       open a world on this machine — desktop engine, or a browser tab
`;

/** What this machine is linked as, in one line. */
export const linkStatusLine = (): string => {
  const cache = loadCache();
  if (!cache || !installSecret(cache)) return "not linked — run `zeromind link`";
  return `linked (install ${cache.install_id}, user ${approvedUser(cache) ?? "?"}, issuer ${cache.issuer ?? "https://origozero.ai"})`;
};

export const runLinkCli = async (argv: string[]): Promise<void> => {
  const out = (s: string) => process.stdout.write(s + "\n");
  if (argv[0] === "link") {
    const at = argv.indexOf("--username");
    await linkMachine({ username: at >= 0 ? argv[at + 1] : undefined, out });
  } else if (argv[0] === "unlink") await unlinkMachine(out);
  else process.stdout.write(HELP);
};
