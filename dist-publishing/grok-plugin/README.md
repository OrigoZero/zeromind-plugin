# Grok Build plugin

This directory is the `zero-engine` plugin for the Grok Build marketplace. It carries the Zero skill and the `zero mcp` stdio server, so on a Grok Bot or in the Grok Build terminal "add the Zero Engine plugin" is the whole setup: the skill teaches the agent the `zero` commands, and the server gives it the engine's tools.

Everything here except this README is rendered from `agent-skill/zero-engine/SKILL.md` and `package.json`'s version by `node tools/render-agent-plugins.mjs` (after `npm run build`). Do not edit the rendered files; change the source and render again. `tests/agent-plugins.test.ts` fails when they are out of date.

## Layout

Per [xAI's plugin marketplace](https://github.com/xai-org/plugin-marketplace):

- `.grok-plugin/plugin.json`: the manifest.
- `skills/zero-engine/SKILL.md`: the skill.
- `.mcp.json`: the `zero` server, `zero mcp` over stdio. It runs the `zero` command the skill installs (`npm install -g` of the release's `zero-cli.tgz`, Node.js 20 or newer); until then Grok lists the server as failing to start.

## What it reaches and needs

- Network: `origozero.ai` (the engine, worlds, publishing), `github.com` (the CLI and engine releases), the npm registry.
- Credentials: none. Not signed in, `zero new` makes the world as the computer's guest. `zero login --no-browser` links an account when a person approves it.
- Hooks: none.

## Try it before the listing

```sh
grok --plugin-dir dist-publishing/grok-plugin
```

or copy this directory to `~/.grok/plugins/zero-engine/`. `grok inspect` lists the skill and the `zero` server.

## Submit (a person's go)

The catalog is a pull request to [xai-org/plugin-marketplace](https://github.com/xai-org/plugin-marketplace) that adds one entry to `.grok-plugin/marketplace.json`. Each release attaches that entry, pinned to the release's commit, as `zero-engine-grok-entry.json` (`node tools/render-agent-plugins.mjs --grok-entry <commit>` prints it):

1. Fork xai-org/plugin-marketplace and append the release's entry to `plugins` in `.grok-plugin/marketplace.json`.
2. `python3 scripts/generate-plugin-index.py`, then `python3 scripts/validate-catalog.py` and `python3 scripts/generate-plugin-index.py --check`.
3. Open the pull request from the fork. An update is a new `sha` in the same entry.
