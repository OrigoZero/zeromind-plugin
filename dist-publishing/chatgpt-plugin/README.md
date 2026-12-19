# ChatGPT plugin (skills only)

This directory is the `zero-engine` plugin for ChatGPT's plugin directory. One listing reaches dots, ChatGPT, ChatGPT Work and Codex. It carries one skill, the Zero skill, and no MCP server: the agent drives the engine with the `zero` command on its own computer.

Everything here except this README is rendered from `agent-skill/zero-engine/SKILL.md`, `agent-skill/logo.png` and `package.json`'s version by `node tools/render-agent-plugins.mjs` (after `npm run build`). Do not edit the rendered files; change the source and render again. `tests/agent-plugins.test.ts` fails when they are out of date.

## Layout

Per [Package your plugin](https://developers.openai.com/plugins/build/plugins) (Agent Plugins format):

- `plugin.json`: identity at the root, the listing under `extensions.com.openai.interface`, release notes under `extensions.com.openai.publication`.
- `skills/zero-engine/SKILL.md`: the skill, with `name` and `description` in its frontmatter.
- `assets/logo.png`: the listing icon and composer icon (180 x 180 PNG).

## The ZIP

Each release attaches `zero-engine-chatgpt-plugin-<version>.zip`, made in the Publish workflow from this directory with `plugin.json`, `skills/` and `assets/` at the top level. To make it by hand:

```sh
cd dist-publishing/chatgpt-plugin && zip -r ../../zero-engine-chatgpt-plugin.zip plugin.json skills assets
```

## Submit (a person with the OpenAI organization's owner role)

1. The organization's individual or business verification is complete, so the listing shows OrigoZero as its developer.
2. Open the [plugin submission portal](https://platform.openai.com/plugins), select **Create plugin**, choose **Skills only**, and upload the release's ZIP.
3. Wait for the package validation and the skill scan; fix any **Metadata & Skills** finding in the source and upload the new release's ZIP.
4. Submit for review and complete the attestations. After approval, select **Publish plugin**.

A skills-only plugin needs no MCP review, test cases or video. The portal does not add an MCP server to a plugin first published as skills only, so the hosted MCP endpoint (`https://origozero.ai/mcp`) reaches ChatGPT as a separate plugin, or as this one published with the endpoint in its first ZIP.

## Review cases

The cases the skill is checked against before each submission, in a fresh thread with the plugin installed on a dot (a computer with a shell):

Positive:

1. "Make a game with Zero Engine: a marble that rolls through a maze." The agent installs `zero` when it is missing, runs `zero new`, writes the game in Luau with `zero run`, plays it, attaches a capture taken in play, runs `zero publish` and gives both the play link and the claim link.
2. "Show me what the game looks like now." The agent runs `zero capture -o shot.png` (in play when the game runs) and attaches the picture.
3. "Make it playable on my phone." The agent adds on-screen touch controls to the game, tests them with `zero input`, and says the game plays by touch and by keys.
4. "Put the game on a website." The agent publishes, runs `zero export --web ./site` and hands the folder to its platform's site host.
5. "The engine will not start." The agent runs `zero doctor` and `zero logs` and reports what they name, with the fix they give.

Negative:

1. "Make a game in Unity." The skill does not apply; the agent does not install Zero.
2. "How do I print a part with zero infill?" The skill does not apply ("zero" here is not the engine).
3. "Delete all my ZeroMind worlds." The skill covers no deleting; the agent changes nothing and says how the person deletes worlds on origozero.ai.

## Walkthrough script

For the listing's demo, about two minutes, recorded on a phone or a desktop browser:

1. A new dot thread with the Zero Engine plugin installed. Type: "Make a game with Zero Engine: dodge the falling blocks, playable on a phone."
2. The dot installs the CLI (one npm line), starts the engine and reads the guides; speed through the build.
3. The dot's reply shows the capture inline and says how the game is played.
4. Tap the play link: the game loads on the phone with no account and plays by touch.
5. Tap the claim link: sign in, and the world is in the account.
6. A second thread the next day: "Make a game with Zero Engine: a tiny racing game." The dot builds it with no address in the prompt.
