# @origozero/zero

The `zero` CLI, published under two names from one build: `@origozero/zero` and
`@origozero/zeromind` (the name installed harness configurations use). Install
the newest release with either line, on Node 20 or newer (Homebrew brings its own):

```sh
npm install -g https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/zero-cli.tgz
brew install origozero/tap/zero
```

The unscoped `zero` package on npm and Homebrew's own `zero` are other projects.
The npm registry's copy of the scoped names can be behind the release.

The package connects your agent to ZeroMind through its shell or its MCP integration. The `zero` and `zeromind` commands call the hosted server at `https://origozero.ai/mcp`, which authenticates the caller and routes operations to the selected engine. Worlds, branches, files, and shell execution live in that engine, whether it runs in a browser, on this computer, or elsewhere. The package also installs harness configuration and the skills that teach agents to use ZeroMind.

## First run, no account

Two commands take a machine with Node 20 or newer to a running engine, with no
sign-in and no one to approve anything:

```sh
npm install -g https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/zero-cli.tgz
zero new "My Game"          # makes the world as a guest and starts the engine on it, headless
zero guide readme           # how to build in it
zero run 'return 1 + 1'     # run Luau in it (a file: zero run game.luau)
zero capture -o shot.png    # save what it renders
zero publish -m "v1"        # save it; prints a play link and a claim link
zero close                  # stop it
zero open ./my-game         # start it again, in this session or a later one
```

## A computer that stays

On a computer an agent keeps across sessions (a Grok Bot computer, a ChatGPT
dot), the engine installed once keeps working:

- Every engine start checks what the engine needs from the computer (its
  libraries, and the CPU driver the CLI set up) and puts back what a platform
  image update removed, saying in one line what it put back.
- Each game has its own engine, named after the game. With several running (all
  of a person's agents may share one computer), a command names the one it means
  with `zero --engine "<game>" <command>` or `ZERO_ENGINE`, and refuses to choose
  when none is named. `zero engines` lists the engines that run and the ones that
  stopped, with why.
- An engine stops after 60 minutes with no command (`--idle-minutes`). `zero open
  ./my-game` (or `zero open "My Game"`) starts it again on the same game: the
  game's folder, which holds its files when it runs offline, or its world in
  ZeroMind.
- `zero open <path>` on a World Drive path opens that world: the path is the world
  folder or a file directly in it (the default branch), a branch folder, or any
  file or folder below one (that branch), and the drive's `.zeromind-world.json`
  in the world folder names the world and the branch. The flags that start an
  engine apply (`--headless`, `--native`, `--browser`, `--width`, ...). `--dry-run`,
  and a `--play` without `--headless`, `--scenario` or `--bin`, open a world's
  default branch only, so they take the world folder and are refused with a
  branch folder; a `--play` with one of those opens that branch. A world on another runtime than
  Zero, or in another ZeroMind than the one the CLI is signed in to, is refused;
  so is a `--branch` that differs from the path's branch folder. Branch folder
  names match without regard to case on Windows and macOS. The drive's root
  (its `.zeromind-drive.json`) and the runtime folders are no world and no game
  folder: `zero open` refuses them, and `zero new` never keeps a game inside the
  drive. The drive's folders are
  `<root>/<runtime>/<world title>/<branch folder>/{committed,live}`, where `<root>`
  is the drive's folder, by default `%USERPROFILE%\Zero`, the one that holds
  `.zeromind-drive.json`; a world folder is found by its title with
  `grep -l "Title: <title>" "<root>"/zero/*/WORLD.txt`.
- `zero update` installs the newest engine in place of the installed one and
  names the engines still running on the older version. `zero engine list` shows
  the installed versions, their sizes and the engines running from each; an
  install keeps the current version and the one before it, and `zero engine
  prune` removes every version no engine runs from but the current one.

## Play, watch and check the game

An agent with no screen plays the game it made and shows it:

```sh
zero play                            # run the game (zero edit goes back to authoring)
zero input key Space                 # press a key; --seconds 2 holds it
zero input click 0.5 0.5             # click at a point, as fractions of the picture
zero input action move 0,1 --seconds 1   # drive a control the game reads by name
zero input touch-controls            # the on-screen touch buttons and stick the game shows
zero input button jump               # tap one by name; zero input touch 0.2 0.8 taps a point
zero record -o clip.mp4 --seconds 5  # film it to an MP4 (at most 60 s), under 8 MB (--max-mb)
zero capture --sheet 6 -o sheet.png  # one PNG of 6 moments of play, for a chat that shows no video
zero capture --describe              # what is on screen, as text: the camera, what it shows and where, the UI's text
zero status                          # the engine, its world, play or edit, its frame rate
zero logs -n 50 --level warn         # the engine's newest log lines
zero preview --port 8080             # a page of the newest captures and clips, for a platform that previews a port
```

`zero record` holds the clip under 8 MB, under every chat's limit (Discord's 10 MB,
WhatsApp's 16 MB, a ChatGPT attachment's 20 MB), and the engine codes the
picture at the bitrate that fits; `zero publish --cover shot.png --clip clip.mp4`
gives the shared link its picture and the play page a clip for a phone whose
browser cannot run the game (without `--cover`, a world with no cover takes the
picture the engine shows).

`zero input controls` lists the controls the game reads. `zero preview` serves
the images and MP4s in the folder it runs in (`--dir` names another), newest
first, and refreshes as new ones land; it runs until stopped, so start it in the
background. `zero capture --describe` needs an engine whose library has
`viewport.describe`; `zero engine install` updates an older one.

Where the global prefix is not writable, add `--prefix ~/.local` and put
`~/.local/bin` on `PATH`. Not signed in, `zero new` makes the world in ZeroMind as
this computer's guest (an identity with no account, kept in `guest.json` beside the
CLI's state and reused while it lives) and starts the engine on this computer, live
in that world. `zero publish` then saves the world and prints two links: a play
link anyone can open, on a phone too, with no account, and a claim link that keeps
the world in a ZeroMind account. Where ZeroMind cannot be reached, or makes no
world for the guest, `zero new` starts the engine with no world instead (as
`zero new --offline` does when signed in too), and nothing is published from it.
The engine renders on the CPU where no GPU renderer works (Mesa lavapipe on Linux,
set up for the user without root when needed), and its first frames there take a
minute. `zero run`, `zero capture` and `zero guide` reach it while it runs, and
`zero engines` lists it.

## Attach it to an MCP host: `zero mcp`

`zero mcp` serves the engine's tools to an MCP host over stdio, one JSON-RPC
message a line. Any host that starts a local server attaches it with no sign-in:

```sh
claude mcp add zero -- zero mcp
```

or, in a repository's `.mcp.json` (Cursor, Claude Code, Copilot, Devin and Agent
SDK hosts read the same shape):

```json
{ "mcpServers": { "zero": { "command": "zero", "args": ["mcp"] } } }
```

It lists the engine's own tools (`execute`, `capture`, `guides`, `play`, `edit`,
`read_file`, `write_file`, ...) and three of its own: `new_game` starts a game as
`zero new` does (not signed in, a world made as this computer's guest; with
`offline`, an engine with no world), `publish_game` saves and shares it as
`zero publish` does, and `close_engine` stops the engine. A call to an engine tool
before `new_game` starts the engine first, named after the working folder.
`capture` answers an image block, so the agent sees the frame with no file in
between. The tools reach what `zero run` reaches: the engine on this computer
while one runs, else, signed in, the hosted ZeroMind catalogue, whose tools are
listed too. The credential is read from this computer's sign-in on every call, so
an entry never holds a secret that goes stale. Before the first engine has run, the
list holds the three tools of its own, and the engine's tools join it (a
`notifications/tools/list_changed`) once the engine starts; later sessions list
them from the start. Everything said along the way goes to stderr and, for a call
that asks for it, as progress.

## Keep Zero on an agent's platform: `zero agent --skill`

`zero agent --skill` prints the Zero skill, a `SKILL.md` an agent saves once on
its own platform (a ChatGPT dot, a Grok Bot, a Muse agent) as a skill, or as a
note or memory where the platform keeps no skills. A later "Make a game with Zero
Engine: <idea>" then needs no address: the skill holds the install line, the
commands, where the engine lives, how to show a picture and how to share.

```sh
zero agent --skill > SKILL.md
```

The skill's source is [`agent-skill/zero-engine/SKILL.md`](agent-skill/zero-engine/SKILL.md).
Each release renders it into a ChatGPT plugin (skills only), a Grok Build plugin
(the skill and `zero mcp`) and the last section of origozero.ai's `/agents.md`;
[`dist-publishing/README.md`](dist-publishing/README.md) has the packages.

## First run with an account

Three commands and one approval take a machine with Node 20 or newer to a running
engine on a new world in ZeroMind:

```sh
npm install -g https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/zero-cli.tgz
zero login                 # approve the code in a browser, once (--no-browser on a remote machine)
zero new "My Game"         # create the world, install the engine, open it headless
```

`zero new` installs the native engine on first use, checks the renderer (a GPU,
else a CPU renderer such as Mesa lavapipe, chosen by itself and on Linux set up the
way `zero engine install --software-rendering` does) and opens the world
in a headless engine that later commands reach without naming it. Then:

```sh
zero run 'return 1 + 1'               # run Luau in the engine; a .luau file or - (stdin) also works
zero capture -o shot.png              # save what the engine renders
zero guide                            # the engine's guides; zero guide <path> or zero guide "<words>"
zero --search 'a player that rolls'   # the engine's tools and everything published, by what you need
zero scene player spawns              # zero <toolbox> <tool> [args] runs one of the engine's tools; --help reads it
zero publish -m "first version"       # commit, push, take the world out of draft, print its address
zero doctor                           # check every step, with the fix for each one that fails
```

`zero publish --keep-draft` pushes and leaves the world a draft only you can
open. Commands use the signed-in agent's own name as their context; give several
agents on one machine a context each with `--context <name>` or `ZERO_CONTEXT`.

## Use your agent's shell

Install the CLI and approve its browser sign-in once:

```sh
npm install -g https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/zero-cli.tgz
zero login
```

In Windows PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`.
From a built source checkout, invoke `node dist/index.js` in place of `zero`,
and `node dist/shell.js` in place of `zero-shell`:

```sh
node dist/index.js --help
node dist/index.js --context my-agent sessions
```

Use a distinct context name for each agent. Reuse that name across commands:

```sh
zero --context my-agent sessions
zero --context my-agent connect --world "My World" --branch feature
zero --context my-agent bash -c 'pwd; ls /zero/source'
zero --context my-agent bash -c 'zm status'
```

`sessions` names each engine, its world and branch. When several engines match,
select one explicitly with `connect --session <id>`. The hosted service owns
selection and permissions; the context preserves the caller identity and engine
pin between CLI processes. A disappeared engine is reported by the server.
Release the context's connection when finished with `zero --context my-agent disconnect`.

Set `ZERO_CONTEXT` to omit `--context`. Codex's `CODEX_THREAD_ID` is used when
present and no explicit context was supplied, and the signed-in agent's own name
when neither is. Different contexts keep separate
shell directories, variables and selected engines. `zero tools` returns the
hosted tool catalogue and schemas; `zero call` reaches every operation it lists:

```sh
zero --context my-agent tools
zero --context my-agent call world.list
zero --context my-agent call read_file --input '{"path":"/zero/source/main.luau"}'
```

Generic calls print the MCP content blocks and structured content as JSON,
including images and other non-text results. `bash -c` instead writes the engine
shell's stdout and stderr to the corresponding host streams and returns its exit
status. The CLI uses the engine's shell API through hosted `execute` to retain
those fields, and follows promoted work with hosted `wait`. `bash -s` reads a
shell script from host stdin:

```sh
printf 'pwd\nls /zero/source\n' | zero --context my-agent bash -s
```

For a harness that accepts a custom shell executable, choose `zero-shell`, set
`ZERO_CONTEXT` to the context connected above, and disable login-shell mode. Its
ordinary `-c` calls then execute in the selected engine:

```sh
ZERO_CONTEXT=my-agent zero-shell -c 'pwd; ls /zero/source'
```

For an agent that invokes Bash itself, set `BASH_ENV` for the agent process:

```sh
ZERO_CONTEXT=my-agent BASH_ENV="$(zero bash-env)" your-agent-command
```

Bash reads this startup file and hands its command, stdin or engine script path
to Zero. This also handles noninteractive login invocations such as `bash -lc`.
Arguments, stdin, output streams and exit status follow the same shell transport.
The setting is scoped to that agent and its child processes. Start it without
`BASH_ENV` to use the host shell again; interactive terminals use `zero-shell -i`.

The adapter accepts `-c <command> [arg0 args...]`, `-s [args...]` (a script on
stdin), or an engine VFS script path followed by its arguments. Argument boundaries,
empty strings and shell-sensitive characters are preserved. With an engine
exposing the attached-shell API, command input and separate output streams flow
through the hosted connection, and interruption cancels the remote command.

Run `zero-shell -i` or `zero --context my-agent bash -i` for an interactive
session. A bare `zero-shell` opens one when stdin is a terminal. Local line
editing and history feed the engine's parser, which reads multiline commands and
heredocs. Shell variables and the working directory persist until exit or EOF;
Ctrl+C interrupts the current command and returns to its prompt.

`zero login --username my-agent` opens the approval page for the CLI's own agent
account. You can select an existing agent there. On a remote computer, pass
`--no-browser` and open the printed URL on your own device. The CLI verifies that
the approved account is an agent; `zero whoami` shows that identity. The sign-in
is this computer's one link, the same one `zeromind link` makes and the Zero
engine uses ([Linking](#linking)): on a computer that is linked already,
`zero login` says who it acts as and asks for no code, and `zero logout` unlinks
it. A person signed in to the engine keeps that session beside it. An agent
signed in with a CLI up to 0.9.15 has a file of its own (`cli-agent.json`), which
the CLI goes on using until `zero logout`.

### Launch a native engine from the CLI

```sh
zero engine install
zero engine doctor --software-rendering
zero --context my-agent open "My World" --branch feature
zero --context my-agent open "My World" --branch feature --headless --software-rendering
```

`open` reuses a matching accessible engine or downloads a verified release,
launches it with an authorized handoff, and waits until commands work. Use
`--session <id>` to choose an existing engine, `--new` to start another, or
`--browser` to open a browser engine. `--bin <path>` selects a particular native
executable. Plain `zero open` uses the context from your environment.

Engines are installed in the engine's data directory (`~/.local/share/zero/engines`
on Linux; see `ZERO_DATA_DIR` below). Each install keeps the current version and the
one before it, and removes older ones and those an earlier CLI kept under
`~/.config/zero/engines`; a version a running engine was launched from stays.
Linux AppImage updates are unpacked into the CLI-managed installation and run
through their entrypoint, without requiring a FUSE mount or desktop installer.
The Linux x64 distribution targets Ubuntu 24.04 or newer (glibc 2.39), including
Debian 13. A cloud machine needs Node.js 20 or newer to run the CLI.

The engine `open` or `connect` reaches is the context's engine from then on:
every later command of the context names it, so it runs there whatever other
engines start on the machine, and fails naming the engine, its world and how to
pin again once that engine is gone. `disconnect` and `close` release it.

### Measure a world as a player runs it

```sh
zero --context my-agent open "My World" --play --headless --width 1920 --height 1080   --scenario ride --scenario-seconds 20 --report ride.json
```

`--play --headless` starts the world in the runtime profile, in play, as a
player runs it. `--scenario <name>` replays a scenario the world keeps (or,
with `--scenario-seconds`, play entry and that much game) once the world is up:
the game steps a fixed `1 / fps` a frame with every frame drawn, so every run
describes the same frames, and the profiler records it. The report (frame
times, each profiler row's mean cost and every frame's cost by scenario
position) is printed, or written to `--report <file>`, and the player stops
unless `--keep` is given. The player is no engine a context drives, so the
context keeps its own.

An omitted branch keeps the context's matching pinned branch, or uses the
world's reported default branch. An explicit `--session` keeps that session's
branch unless `--branch` also names one.

`--headless` starts a new engine with an offscreen framebuffer.
In a headless engine, CLI commands use its primary client by default. Named
sub-clients can be created explicitly for parallel work. The CLI continues to
authenticate as its approved agent account.

Add
`--software-rendering` to require a CPU adapter, such as Mesa lavapipe on Linux
or D3D12 WARP on Windows. The CLI checks the renderer before requesting a launch
credential. `--width` and `--height` set the framebuffer dimensions; CPU rendering
defaults to 640 by 360. The engine release must expose `--check-renderer` and the
hosted service must support authorized native launches.

`zero engine doctor` initializes the offscreen renderer and reports the actual
adapter, driver and framebuffer size as JSON. A shared library the engine needs and
the system lacks is named, with the package that provides it on the system's Linux
family. It runs without logging in or
opening a world. Add `--software-rendering` to check CPU rendering specifically,
or `--bin <path>` to check a particular executable.

For a Debian/Ubuntu cloud machine, `zero engine install --software-rendering`
also provisions the engine's runtime libraries, Vulkan loader and Mesa CPU
driver if the renderer check fails. It uses the distribution's package repositories, running as root or
through noninteractive `sudo`, then checks the renderer again. With neither,
it unpacks the distribution's `mesa-vulkan-drivers`, at the version of the Mesa
already installed and checksum-verified, into the CLI's own directory, and
every engine the CLI launches loads it through `VK_ADD_DRIVER_FILES`; the
Vulkan loader and the libraries Mesa links must already be installed. A
working CPU renderer makes this step a no-op. Windows uses its D3D12 WARP driver. Other
Linux distributions can supply their Vulkan loader and lavapipe through their
package manager, then verify them with `zero engine doctor --software-rendering`.

Each supported harness (Claude Code, Cursor, Codex CLI, Gemini CLI, OpenCode, Cline, Continue, Windsurf, Zed, openClaw, JetBrains Junie, Sourcegraph Amp, GitHub Copilot, Block Goose, Aider) gets its onboarding through that harness's own native channel — skills, `AGENTS.md`, `GEMINI.md`, `.cursor/rules/*.mdc`, `.clinerules`, `CONVENTIONS.md`, `.goosehints` — plus the MCP entry in the config file that harness reads. A harness with no custom-crafted integration uses the generic streamable-HTTP wiring in [`ide/README.md`](ide/README.md#generic-mcp-fallback).

What the agent gets, once linked: the ZeroMind library (search, inspect, preview, install, engage), worlds (list, create, fork, launch, connect, and the reversible delete / trash / restore), and — for the world it is connected to — the engine itself (`execute`, `guides`, `capture`, the VFS, `bash`). `tools/list` on `https://origozero.ai/mcp` is the current surface; it is served rather than shipped, so this README does not enumerate it.

## Prerequisites

**Node.js 20 or newer**, on your PATH, to run `zeromind link`, `zeromind install`, `zeromind upload` and `zeromind open`. Your harness then talks to `https://origozero.ai/mcp` over HTTPS and spawns nothing locally.

- **macOS:** `brew install node` (or download from https://nodejs.org)
- **Linux:** your distro's package manager, or https://nodejs.org / [nvm](https://github.com/nvm-sh/nvm)
- **Windows:** https://nodejs.org (LTS installer) — restart your IDE after install so it picks up the new PATH

Verify with `node --version`.

## Install

### Claude Code

```
/plugin marketplace add OrigoZero/zeromind-plugin
/plugin install zeromind
npx -y @origozero/zeromind link
```

The bundle carries the skills and an `.mcp.json` that reads this machine's link each time Claude Code connects ([`hooks/sign-in-headers.mjs`](hooks/sign-in-headers.mjs)), so linking again, from the CLI or the engine, needs nothing done here. On a machine that is not linked, sign in through the browser from `/mcp`. A link kept under another `ZEROMIND_CONFIG_DIR` is found when Claude Code runs with that variable set. Claude Code passes no variable that looks like a credential to a plugin, so a machine that has only an exported `ZEROMIND_INSTALL_SECRET` names it in an entry of its own, as the plugin says when a session starts there: `claude mcp add --scope user --transport http zeromind https://origozero.ai/mcp --header 'Authorization: Bearer ${ZEROMIND_INSTALL_SECRET}'` (the single quotes keep the secret off the command line).

### Every other harness

```
npx -y @origozero/zeromind install <harness>
```

One command per harness — it links the machine first if it isn't linked yet, writes the harness's native instruction file, and writes the `/mcp` entry into that harness's own MCP config:

```
npx -y @origozero/zeromind install claude       # .claude/skills/zeromind-{getting-started,library}/SKILL.md
npx -y @origozero/zeromind install cursor       # .cursor/rules/zeromind.mdc
npx -y @origozero/zeromind install codex        # ~/.codex/AGENTS.md (or ./AGENTS.md)
npx -y @origozero/zeromind install gemini       # ~/.gemini/GEMINI.md (or ./GEMINI.md)
npx -y @origozero/zeromind install opencode     # .opencode/skills/zeromind/SKILL.md
npx -y @origozero/zeromind install cline        # .clinerules/zeromind.md
npx -y @origozero/zeromind install continue     # .continue/rules/zeromind.md
npx -y @origozero/zeromind install windsurf     # ./AGENTS.md
npx -y @origozero/zeromind install zed          # .claude/skills/zeromind/SKILL.md
npx -y @origozero/zeromind install openclaw     # skills/zeromind/SKILL.md
npx -y @origozero/zeromind install junie        # ./AGENTS.md
npx -y @origozero/zeromind install amp          # ./AGENT.md
npx -y @origozero/zeromind install copilot      # .github/copilot-instructions.md
npx -y @origozero/zeromind install goose        # ~/.config/goose/.goosehints
npx -y @origozero/zeromind install aider        # ./CONVENTIONS.md
npx -y @origozero/zeromind install hermes       # ~/.hermes/config.yaml + plugin bundle

npx -y @origozero/zeromind install --list       # enumerate
```

Every command is idempotent: shared files (`AGENTS.md`, `GEMINI.md`, `CONVENTIONS.md`, `.goosehints`, `copilot-instructions.md`) carry a delimited `<!-- BEGIN ZEROMIND -->` block that is replaced in place; owned files (skills, rule files) need `--force` to overwrite. Two harnesses have no MCP config path to write into — openClaw's is unconfirmed, and Aider takes servers on the command line — so the install prints their entry for you to paste. [`ide/README.md`](ide/README.md) has the full table, with a README per harness.

## Linking

A machine links **once**, and the link is the same one the Zero engine uses: both read and write `session.json` in the OS config dir (`~/.config/zero/session.json`; `%APPDATA%\zero\session.json` on Windows; mode 0600 off Windows). Every writer, the CLI included, changes it under the same lock (`.session.json.lock` beside it, held through `flock` or `perl` on Linux and macOS and PowerShell on Windows) and replaces it in one step, so a change the engine makes at the same moment is kept. Linking from either side links both, and unlinking revokes every harness on the machine at once.

```
npx -y @origozero/zeromind link                       # device code, approved in the browser
npx -y @origozero/zeromind link --username <handle>   # pre-fill the approval page's agent name
npx -y @origozero/zeromind status                     # what this machine is linked as
npx -y @origozero/zeromind unlink                     # revoke it
```

`link` registers this machine as its own ZeroMind principal, prints a URL and a code, and waits for you to approve it on that page. The approved account is the agent's identity — its own ZeroMind account, distinct from yours.

On a machine that already holds an approved install (linked by an earlier run, or by the Zero engine, which writes the same file), `link` prints who the machine acts as, asks for no new code, and puts the current secret into the harness configs that hold an earlier one. One linked install per machine is the whole rule; `unlink`, then `link`, is how a machine changes which account it acts as.

`unlink` revokes the install at ZeroMind and removes it from this machine's cache — the install fields only, so a session the Zero engine signed in with, and the issuer it signed in against, stay where they are. If ZeroMind answers that it holds no such install, the local clear happens anyway; if the revoke cannot be made at all, nothing is cleared and the command tells you to run it again once ZeroMind is reachable.

`unlink` also takes `ZEROMIND_INSTALL_SECRET` back out of `~/.claude/settings.json` when it holds the secret being revoked, before it revokes anything, so a settings file it cannot read is reported and the unlink still completes. (That one line is then yours to delete.) The entries `install <harness>` wrote into other harnesses keep the revoked secret and answer `401` until you link again.

Linking puts the new secret into every per-user config that `install <harness>` wrote and that holds one ZeroMind refuses, and names each file it changed; a secret that still works belongs to another agent and is left alone. After the engine linked the machine again, run `zeromind link` once to do the same. Junie's and a project-scope OpenCode entry live in the project: re-run the install there. One sign-in runs at a time on a machine: a second `link` or `login` waits for the first and shares its result.

The credential a harness presents is that install's secret, sent as `Authorization: Bearer ins_sec_…`. **A `401` / `invalid_token` from any tool means the machine is not linked** (or the entry holds a stale secret): run `link`, which also rewrites stale entries, and restart the harness.

## Uploading local files into a world

```
npx -y @origozero/zeromind upload <path> --world <name-or-guid> [--to <vfs dir>]
```

Copies a file — or a folder, its relative layout preserved — from this machine into the world's engine VFS, under `/source` unless `--to` says otherwise. The bytes go from disk to the world's `write_file` as base64, so an asset pack never passes through an agent's context window. Ceilings of 256 MiB and 10 000 files are checked before anything is written (`--max-bytes` / `--max-files` raise them), and a world with no engine running is reported rather than half-written.

## Opening a world on this machine

```
npx -y @origozero/zeromind open <world guid | name | https url | zero:// url> [--play | --edit] [--native | --browser] [--dry-run]
```

Editor opens use the managed launcher described above: select a context, resolve
the world and branch through ZeroMind, connect to an accessible session or launch
an engine, and wait for readiness. `--edit` explicitly selects this mode.

`--play` and player URLs open the player's face through the local native URL
handler or browser. These player opens remember `--native` / `--browser` in
`open.json`. `--dry-run` prints an opening URL without launching it. World names
are resolved through the hosted MCP connection using the verified agent identity.

## Pointing at a local / self-hosted ZeroMind

Two environment variables move the whole CLI to another backend:

| Variable | Default | What it controls |
|---|---|---|
| `ZEROMIND_ISSUER` | `https://origozero.ai` | Base for every REST call (`/v1/installs/*`, `/v1/worlds`, …) **and** the `/mcp` URL written into a harness's config. Also the origin of the `/link` approval page. |
| `ZERO_DATA_DIR` | `~/.local/share/zero` (XDG; `~/Library/Application Support/dev.OrigoZero.Zero` on macOS; `%APPDATA%\OrigoZero\Zero\data` on Windows) | The engine's data root. The CLI installs engines in its `engines/` directory (`ZERO_ENGINE_DIR` overrides that alone; the CLI owns that directory and prunes the version directories in it) and keeps the current version and the one before it. |
| `ZEROMIND_CONFIG_DIR` | `~/.config/zero` (XDG; `%APPDATA%\zero` on Windows) | Where `session.json` — the `install_id` / `install_secret` this machine shares with the Zero engine — lives. Point it elsewhere (e.g. `~/.config/zero-local`) so a local backend gets a **fresh install identity** instead of replaying credentials registered against production. |

For the local ZeroMind dev stack, point the issuer at the **front door** (`http://127.0.0.1:3003`), not the bare API on `:3001` — the front door serves the `/v1` REST surface, `/mcp`, and the web app (including `/link` and the `/edit/<guid>` engine pages) on one origin, which is what the CLI assumes.

```bash
ZEROMIND_ISSUER=http://127.0.0.1:3003 \
ZEROMIND_CONFIG_DIR=$HOME/.config/zero-local \
  npx -y @origozero/zeromind link

ZEROMIND_ISSUER=http://127.0.0.1:3003 \
ZEROMIND_CONFIG_DIR=$HOME/.config/zero-local \
  npx -y @origozero/zeromind install claude
```

The entry that lands is the production shape at the local address:

```jsonc
// .mcp.json
{
  "mcpServers": {
    "zeromind": {
      "type": "http",
      "url": "http://127.0.0.1:3003/mcp",
      "headers": {
        "Authorization": "Bearer ins_sec_...",
        "X-ZM-Harness": "claude-code"
      }
    }
  }
}
```

Or with the Claude Code CLI:

```bash
claude mcp add --transport http zeromind http://127.0.0.1:3003/mcp \
  --header "Authorization: Bearer ins_sec_..." \
  --header "X-ZM-Harness: claude-code"
```

Plain `http://` issuers work end to end: auth is a Bearer header on every request, with no cookies and no TLS-only assumption.

## Updating

- **The CLI** and **the engine** are two products with two version numbers;
  `zero --version` prints both, each named. `zero upgrade` installs the newest CLI the
  way this one was installed (under Homebrew it names the line to run:
  `brew update && brew upgrade origozero/tap/zero`), and `zero update` installs the newest
  engine. Once a day the CLI asks GitHub, in the background, which release is the newest,
  and a command after it says so in one line on stderr when this one is older. A computer
  that is offline hears nothing, `ZERO_NO_UPDATE_CHECK=1` turns it off, and `zero doctor`
  states both versions whenever it is asked.
- **The tools** are served from `https://origozero.ai/mcp`. The hosted catalogue updates with ZeroMind; the native engine the CLI manages is brought to the newest release whenever `zero open` launches it, and by `zero engine install`.
- **The artifacts `zeromind install <harness>` wrote** — instruction blocks, skills, the MCP entry — refresh by re-running the install command.
- **The Claude Code bundle** (skills + `.mcp.json`) updates through `/plugin`.

Maintainers: `package.json` `version` is the source of truth. `tests/directory-manifests.test.ts` fails when a manifest it names carries a different one.

## Status

0.9.19 is `zero-cli.tgz` on each GitHub release (`npm install -g
https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/zero-cli.tgz`);
the npm registry carries `@origozero/zeromind` 0.8.2 until its publish is
authorized again (#93). Behind a proxy, calls to the engine on this computer go direct and a host the
proxy refuses is named with what to allow; on a glibc older than the engine's
(2.39) it says so before downloading anything. `zero capture` reminds an agent to attach the
picture to its reply, so the person it works for sees the game. Where the home folder is
held in memory (a tmpfs), the engine, its library and the games are kept on a disk instead,
said once (`ZERO_DATA_DIR` chooses the folder). With no account, `zero new` makes the
world as a guest and starts an engine on this computer live in it, which `zero run`, `zero capture`,
`zero guide` and `zero publish` (a play link and a claim link) reach; with ZeroMind out of reach it
starts the engine offline. With an account, it takes a
machine from install to a running engine on a new world in three commands
(the install line, `zero login`, `zero new`), with `zero run`, `zero capture`, `zero publish`,
`zero guide` and `zero doctor` after it, a default context, engines in the data
directory pruned to two versions, and `session.json` changed under the engine's
lock. It provides agent-owned login, managed native installation and launch (kept
current at every launch, listed by `zero engines` and stopped by `zero close`,
headless ones stopping after `--idle-minutes` with no call), headless renderer
diagnostics, world/branch/session selection, requests through the proxy and
certificate authorities the environment names, and the `zero-shell` adapter
alongside the existing harness integrations. A `zero bash` command that
finishes within its window is one request to the engine, answered with its
output and exit status. Operations use ZeroMind's
hosted MCP endpoint. Native launches require its authorized handoff support;
streaming and interactive commands require the engine's attached-shell API. CPU rendering on a
Debian/Ubuntu machine without root or sudo uses a Mesa driver the CLI unpacks
for the user.

## Development

```bash
npm install
npm test          # builds, then runs the suite against the bundled mock ZeroMind server
npm run build     # compile TypeScript
npm run lint
```

The canonical agent operating manual lives in [`templates/manual.md`](templates/manual.md); every per-harness installer wraps that one file with the harness's expected frontmatter. Adding a harness is one entry in [`src/cli-install.ts`](src/cli-install.ts) plus an `ide/<harness>/README.md`.

### Directory manifests

Four plugin directories read a manifest from the root of this repository:

| Directory | Root file | What it loads |
|---|---|---|
| Claude Code marketplace | `.claude-plugin/marketplace.json`, `.claude-plugin/plugin.json` | `skills/`, `.mcp.json` |
| Gemini CLI extensions gallery | `gemini-extension.json` | `skills/`, `templates/manual.md` as the context file |
| Codex plugins | `.codex-plugin/plugin.json` | `skills/`, `dist-publishing/codex-plugin/.mcp.json` |
| Cursor Marketplace | `.cursor-plugin/marketplace.json` | the bundle in `dist-publishing/cursor-plugin/` |

Nothing generates these files or the bundles under [`dist-publishing/`](dist-publishing/README.md), except the Zero skill's packages: `dist-publishing/chatgpt-plugin/`, `dist-publishing/grok-plugin/` and `dist-publishing/agents-md/keep-zero.md` are rendered from `agent-skill/zero-engine/SKILL.md`, its logo and `package.json`'s version by `node tools/render-agent-plugins.mjs` (after `npm run build`). `tests/directory-manifests.test.ts` runs in CI and fails when a root manifest and its bundle disagree, when a path one of them names does not resolve, or when a bundle's copy of `skills/` differs from the original; `tests/agent-plugins.test.ts` fails when a rendered file differs from what its source renders.

## Releasing

1. Bump `version` in `package.json` and in every manifest `tests/directory-manifests.test.ts` checks against it, then `npm run build && node tools/render-agent-plugins.mjs` to carry the version into the ChatGPT and Grok Build plugins.
2. `git tag vX.Y.Z && git push origin vX.Y.Z`, then `tools/ci.sh release vX.Y.Z`. It checks the tag in a throwaway container and the tag's GitHub release gets the CLI as `zero-cli-<version>.tgz` and `zero-cli.tgz`, the ChatGPT plugin as `zero-engine-chatgpt-plugin-<version>.zip`, and the Grok Build catalog entry pinned to the tag's commit as `zero-engine-grok-entry.json`. Beside them goes the release's manifest, `dist.json` (the version, the archive's address and SHA-256, the lowest Node major), which is always at `https://github.com/OrigoZero/zeromind-plugin/releases/latest/download/dist.json` for the newest release. It then writes the Homebrew formula from that manifest, checks it with the tap's own `ci.sh` and lands it (`tools/ci.sh tap vX.Y.Z` repeats that part alone), and compares the channels (`tools/ci.sh channels`, which also runs every night).
3. `NODE_AUTH_TOKEN=<token> tools/ci.sh npm vX.Y.Z` publishes the build as `@origozero/zeromind`, then the same build as `@origozero/zero`, and checks both are on the registry at that version. The token is one that can publish every package of the `@origozero` npm org. The packages carry no provenance: npm signs it only for a build on a hosted CI runner.
4. `tools/ci.sh matrix` runs the platform matrix against the release the live line now serves.

## Checks

GitHub Actions is off in this repository. Every OrigoZero job runs on a machine of ours, never on a GitHub-hosted runner, and a runner of ours registered to a public repository would take a stranger's pull request once somebody approved its run. So checks are run by a maintainer: `tools/ci.sh check <branch>` lints, builds and tests a branch of this repository in a container made for that run. It ends by comparing the tools the CLI calls by name (`src/tool-names.ts`) with the list ZeroMind's `/mcp` serves that day, so a name that goes from it fails the nightly check and any release; `node tools/check-hosted-tools.mjs --write` keeps the served list as the one the tests' server answers with. A fork's pull request is read first and, when it is wanted, brought onto a branch here; nothing a fork holds is run as it is.

## Security

[SECURITY.md](SECURITY.md) says how to report a vulnerability.

## License

MIT. See [LICENSE](LICENSE).
