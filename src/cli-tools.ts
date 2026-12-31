// The engine's packaged tools from this computer's own shell, in the words the
// engine's guides use: `zero --search <words>`, `zero <toolbox>` and
// `zero <toolbox> <tool> [args]`. The words go to the engine's `zero` command
// as they were typed, and its output and exit code come back.

import { engineClient, shellQuote } from "./cli-first-run.js";

export const TOOLS_HELP = `zero --search '<words>'                   search the engine's tools and everything published for what you need (-k)
zero tool                                list the engine's toolboxes
zero <toolbox> [<tool>] [--help]         list a toolbox's tools, or read what one tool takes
zero <toolbox> <tool> [args]             run it in the engine: zero scene player spawns
                                         (zero tool <toolbox> ... names a toolbox whatever it is called)
`;

/** Commands of this program that take no bare word, and are toolboxes of the engine too. */
const SHARED_NAMES = ["agent", "capture", "logs"];

/** Whether `args` name a toolbox of the engine by the name of a command here: `zero capture frame`. */
export const namesSharedToolbox = (args: string[]): boolean =>
  SHARED_NAMES.includes(args[0]) && args.length > 1 && !args[1].startsWith("-");

/** The engine's shell command for `words`, each reaching it as it was typed. */
export const toolCommand = (words: string[]): string => ["zero", ...words].map(shellQuote).join(" ");

/** Run the engine's `zero <words>` in the engine this context reaches, with its output and exit code. */
export async function runToolCommand(words: string[], context: string | undefined): Promise<void> {
  const log = (line: string) => {
    process.stderr.write(line + "\n");
  };
  const { runShell } = await import("./cli-remote.js");
  const word = words[0];
  const named = word !== undefined && !word.startsWith("-");
  let client;
  try {
    ({ client } = await engineClient(context, log));
  } catch (error) {
    const reason = (error as Error).message;
    throw new Error(
      named
        ? `"${word}" is no command of this program (zero --help lists them), and the engine's toolboxes answer while an engine runs. ${reason}`
        : reason,
    );
  }
  try {
    process.exitCode = await runShell(client, toolCommand(words), undefined, (text) => {
      process.stderr.write(text);
      if (named && text.includes(`unknown toolbox '${word}'`))
        log("zero --help lists this program's own commands, and zero tool the engine's toolboxes.");
    });
  } finally {
    await client.close();
  }
}
