// `zero mcp`: the engine's tools for an MCP host, over stdio. An MCP host
// (Claude Code, Cursor, Codex, Devin, Copilot, any Agent SDK host) starts
// `zero mcp` and speaks JSON-RPC on its stdin and stdout, one message a line.
// The tools are the ones `zero run` and `zero capture` reach: the engine on
// this computer while one runs, else, signed in, the hosted ZeroMind
// catalogue; with neither, the engine starts on first use, as `zero new`
// starts it. Three tools of its own start, publish and stop a game.
//
// A server reaches one engine on this computer: the one `zero --engine <name>
// mcp` (or `ZERO_ENGINE`) names, the one its new_game started, or else the
// only one that runs.

import { createInterface } from "node:readline";
import { basename, resolve } from "node:path";
import { homedir } from "node:os";
import type { ToolOutcome } from "./mcp-client.js";
import { ENGINE_ENV, LocalEngineClient, chooseLocalEngine, localEngineNamed } from "./local-engine.js";
import { saveEngineTools, savedEngineTools } from "./engine-tools.js";

export const MCP_HELP = `zero mcp                                  serve the engine's tools to an MCP host over stdio:
                                         claude mcp add zero -- zero mcp, or {"command":"zero","args":["mcp"]}
                                         in a .mcp.json; the engine starts on first use with no sign-in, and
                                         signed in, the hosted ZeroMind tools are served as well
`;

/** The protocol revisions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

type Json = Record<string, unknown>;

/** A tool's answer, as MCP's `tools/call` result carries it. */
export type ToolResult = { content: unknown[]; isError?: boolean; structuredContent?: unknown };

/** Tools served from one place: the local engine, or the hosted catalogue. */
export type ToolSource = {
  listTools(): Promise<unknown[]>;
  callTool(name: string, args: Json): Promise<ToolResult>;
};

/** What the server reaches; a test stands in for each. */
export type McpDeps = {
  /** The engine running on this computer, with a key that changes when another one starts. */
  local(): { key: string; tools: ToolSource } | undefined;
  /** The hosted catalogue, when this computer is signed in. */
  hosted(): Promise<ToolSource | undefined>;
  /** Start a game, as `zero new` does. */
  start(options: { name: string; offline?: boolean }, log: (line: string) => void): Promise<Json>;
  /** Publish the engine's world, as `zero publish` does. */
  publish(
    options: { message: string; keepDraft: boolean },
    log: (line: string) => void,
  ): Promise<Json>;
  /** Stop the engines `zero close` stops. */
  close(): Promise<Json[]>;
  /** The local engine's tool list kept from its last start, and keeping a new one. */
  savedTools(): unknown[];
  saveTools(tools: unknown[]): void;
  /** The name a game started on first use gets. */
  defaultName(): string;
};

/** What the agent reads when it attaches. */
export const INSTRUCTIONS = `Zero Engine: make games with code. Start with new_game { "name": "<game>" }: it starts the engine (no account needed; with none, the world is made as this computer's guest). Then guides {} lists how to build (read the readme guide first), execute runs Luau in the engine, capture answers a picture of what it renders (look at it, and show it to the person you work for), play and edit switch the game between playing and editing, and publish_game shares it with a link. close_engine stops the engine. Any engine tool called before new_game starts the engine first.`;

const OWN_TOOLS = [
  {
    name: "new_game",
    description:
      "Start a game: make its world and start the engine every other tool reaches. Call it first. Not signed in, the world is made in ZeroMind as this computer's guest (no account), and publish_game then answers a play link and a link that claims it; with offline, or when ZeroMind cannot be reached, the engine runs on this computer with no world, and nothing can be published from it. Signed in, the world is made in the account. The first start installs the engine, which can take a few minutes.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The game's name, which its world takes." },
        offline: {
          type: "boolean",
          description: "Start the engine on this computer with no world in ZeroMind.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "publish_game",
    description:
      "Commit and push the game's world and share it: answers the address anyone can play it at (as a guest, the play link and the link that claims the world into an account). Give the person the links.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "What this version changed." },
        keep_draft: {
          type: "boolean",
          description: "Push, but leave the world a draft only its owner opens.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "close_engine",
    description: "Stop the game's engine. new_game, or any engine tool, starts one again.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const OWN_NAMES = new Set(OWN_TOOLS.map((tool) => tool.name));

const nameOf = (tool: unknown) =>
  tool && typeof tool === "object" ? String((tool as { name?: unknown }).name ?? "") : "";

const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }] });

const failure = (error: unknown): ToolResult => ({
  content: [{ type: "text", text: (error as Error)?.message ?? String(error) }],
  isError: true,
});

/** A JSON-RPC error a request answers with instead of a result. */
class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** A tool's answer from a client of the CLI's own shape, as MCP carries it. */
export function toolResult(outcome: ToolOutcome): ToolResult {
  const content =
    Array.isArray(outcome.content) && outcome.content.length
      ? outcome.content
      : [{ type: "text", text: outcome.text }];
  return {
    content,
    ...(outcome.isError ? { isError: true } : {}),
    ...(outcome.structuredContent !== undefined &&
    outcome.structuredContent !== null &&
    typeof outcome.structuredContent === "object" &&
    !Array.isArray(outcome.structuredContent)
      ? { structuredContent: outcome.structuredContent }
      : {}),
  };
}

export class ZeroMcpServer {
  /** Whether the host has listed the tools, so a change is worth telling it. */
  private listed = false;
  private starting?: Promise<Json>;
  private localNames?: { key: string; names: Set<string> };

  constructor(
    private readonly deps: McpDeps,
    private readonly send: (message: Json) => void,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** Answer one message from the host; a notification gets no answer. */
  async handle(message: unknown): Promise<void> {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
    if (id === undefined || id === null) return;
    try {
      const result = await this.dispatch(String(method), (params ?? {}) as Json);
      this.send({ jsonrpc: "2.0", id, result });
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603;
      this.send({ jsonrpc: "2.0", id, error: { code, message: (error as Error).message } });
    }
  }

  private async dispatch(method: string, params: Json): Promise<Json> {
    switch (method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const { VERSION } = await import("./package-version.js");
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "zero", version: VERSION },
          instructions: INSTRUCTIONS,
        };
      }
      case "ping":
        return {};
      case "tools/list":
        this.listed = true;
        return { tools: await this.tools() };
      case "tools/call": {
        const name = params.name;
        if (typeof name !== "string" || !name)
          throw new RpcError(-32602, "tools/call names no tool");
        const args = (params.arguments ?? {}) as Json;
        if (typeof args !== "object" || Array.isArray(args))
          throw new RpcError(-32602, "tools/call arguments must be an object");
        const meta = params._meta as { progressToken?: unknown } | undefined;
        return (await this.call(name, args, this.progress(meta?.progressToken))) as Json;
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  /** A log that reaches the host as progress on the call that asked, and stderr. */
  private progress(token: unknown): (line: string) => void {
    let step = 0;
    return (line: string) => {
      this.log(line);
      if (typeof token === "string" || typeof token === "number")
        this.send({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: token, progress: ++step, message: line },
        });
    };
  }

  /**
   * Every tool served now: this server's own, then the engine's and the
   * catalogue's. A source that cannot list its tools is logged and left out;
   * the engine's tools then come from the list kept at its last start, so the
   * host always holds this server's own tools and the engine's.
   */
  private async tools(): Promise<unknown[]> {
    let local: ReturnType<McpDeps["local"]>;
    try {
      local = this.deps.local();
    } catch (error) {
      this.log((error as Error).message);
    }
    let engine: unknown[] | undefined;
    if (local) {
      try {
        engine = await local.tools.listTools();
        this.localNames = { key: local.key, names: new Set(engine.map(nameOf)) };
        this.deps.saveTools(engine);
      } catch (error) {
        this.log(`The engine on this computer did not list its tools: ${(error as Error).message}`);
      }
    }
    let catalogue: unknown[] | undefined;
    try {
      const hosted = await this.deps.hosted();
      if (hosted) catalogue = await hosted.listTools();
    } catch (error) {
      this.log(`The hosted ZeroMind tools are not listed: ${(error as Error).message}`);
    }
    // Signed in with no engine here, the catalogue serves the engine's tools.
    if (!engine && (local || !catalogue)) engine = this.deps.savedTools();
    const seen = new Set((engine ?? []).map(nameOf));
    const served = [...(engine ?? []), ...(catalogue ?? []).filter((t) => !seen.has(nameOf(t)))];
    return [...OWN_TOOLS, ...served.filter((tool) => !OWN_NAMES.has(nameOf(tool)))];
  }

  private async call(name: string, args: Json, log: (line: string) => void): Promise<ToolResult> {
    try {
      if (name === "new_game") return await this.newGame(args, log);
      if (name === "publish_game") return await this.publishGame(args, log);
      if (name === "close_engine") return await this.closeEngine();
      return await this.engineCall(name, args, log);
    } catch (error) {
      return failure(error);
    }
  }

  /** Whether the local engine serves `name`. */
  private async localHas(
    local: { key: string; tools: ToolSource },
    name: string,
  ): Promise<boolean> {
    if (this.localNames?.key !== local.key) {
      const tools = await local.tools.listTools();
      this.localNames = { key: local.key, names: new Set(tools.map(nameOf)) };
      this.deps.saveTools(tools);
    }
    return this.localNames.names.has(name);
  }

  private async engineCall(
    name: string,
    args: Json,
    log: (line: string) => void,
  ): Promise<ToolResult> {
    const local = this.deps.local();
    if (local) {
      if (!(await this.localHas(local, name))) {
        const hosted = await this.deps.hosted();
        if (hosted) return await hosted.callTool(name, args);
      }
      return await local.tools.callTool(name, args);
    }
    const hosted = await this.deps.hosted();
    if (hosted) return await hosted.callTool(name, args);
    // First use: the engine starts as new_game starts it.
    const game = this.deps.defaultName();
    log(`No engine runs yet; starting one for the game "${game}", as new_game does.`);
    const started = await this.startOnce({ name: game }, log);
    const engine = this.deps.local();
    if (!engine) throw new Error("The engine started, and then stopped before it took the call.");
    const answer = await engine.tools.callTool(name, args);
    return {
      ...answer,
      content: [
        ...answer.content,
        {
          type: "text",
          text: `Started the engine for this call: ${JSON.stringify(started)}`,
        },
      ],
    };
  }

  /** Start a game, once at a time: a second start while one runs waits for it. */
  private async startOnce(
    options: { name: string; offline?: boolean },
    log: (line: string) => void,
  ): Promise<Json> {
    if (!this.starting) {
      this.starting = this.deps.start(options, log).finally(() => {
        this.starting = undefined;
        this.changed();
      });
    }
    return await this.starting;
  }

  private async newGame(args: Json, log: (line: string) => void): Promise<ToolResult> {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) throw new Error('new_game needs a name: { "name": "<game>" }');
    if (args.offline !== undefined && typeof args.offline !== "boolean")
      throw new Error("offline is true or false");
    if (this.starting)
      throw new Error("An engine is starting already; wait for it, then call the engine's tools.");
    let running: ReturnType<McpDeps["local"]>;
    try {
      running = this.deps.local();
    } catch {
      // Several engines of other games run here, none of them this server's: this game starts its own.
      running = undefined;
    }
    if (running)
      throw new Error(
        "An engine already runs for a game; close_engine stops it, then new_game starts the next.",
      );
    const started = await this.startOnce({ name, ...(args.offline ? { offline: true } : {}) }, log);
    return text(
      `${JSON.stringify(started, null, 2)}\nNext: guides {} lists how to build (read the readme guide first); execute runs Luau in the engine; capture answers a picture of what it renders, which you show the person you work for; publish_game shares the game.`,
    );
  }

  private async publishGame(args: Json, log: (line: string) => void): Promise<ToolResult> {
    const message =
      typeof args.message === "string" && args.message.trim()
        ? args.message
        : "Publish from zero mcp";
    const published = await this.deps.publish(
      { message, keepDraft: args.keep_draft === true },
      log,
    );
    return text(JSON.stringify(published, null, 2));
  }

  private async closeEngine(): Promise<ToolResult> {
    const closed = await this.deps.close();
    this.changed();
    return text(JSON.stringify({ closed }, null, 2));
  }

  /** Tell a host that listed the tools that the list may have changed. */
  private changed(): void {
    this.localNames = undefined;
    if (this.listed) this.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }
}

/** The name a game started on first use gets: the working folder's, unless that is the home folder or the root. */
export function defaultGameName(cwd = process.cwd()): string {
  const folder = resolve(cwd);
  if (folder === resolve(homedir()) || folder === resolve("/")) return "My game";
  return basename(folder) || "My game";
}

/** The server's reach on this computer: the CLI's own engine, sign-in and commands. */
export function cliDeps(context: string | undefined, log: (line: string) => void): McpDeps {
  // The hosted client, kept for the credential it was made with.
  let hosted: { secret: string; source: Promise<ToolSource | undefined> } | undefined;
  const signedIn = async (): Promise<ToolSource | undefined> => {
    const { cliBearer } = await import("./cli-agent.js");
    let bearer: string;
    try {
      bearer = await cliBearer();
    } catch (error) {
      if (!/^Run zero login/.test((error as Error).message))
        log(`Serving the engine on this computer alone: ${(error as Error).message}`);
      return undefined;
    }
    const { McpHttpClient } = await import("./mcp-client.js");
    const { remoteUrl } = await import("./server-spec.js");
    const { conversationId } = await import("./cli-state.js");
    const endpoint = remoteUrl();
    const client = new McpHttpClient(
      endpoint,
      bearer,
      "zero-mcp",
      await conversationId(endpoint, context),
    );
    return {
      listTools: () => client.listTools(),
      callTool: async (name, args) => toolResult(await client.callNamed(name, args)),
    };
  };
  return {
    local: () => {
      // The engine this server started or was given, else the only one that runs.
      const pinned = process.env[ENGINE_ENV] || undefined;
      const engine = pinned ? localEngineNamed(pinned) : chooseLocalEngine();
      if (!engine) return undefined;
      const client = new LocalEngineClient(engine);
      return {
        key: `${engine.pid}:${engine.port}:${engine.startedAt}`,
        tools: {
          listTools: () => client.listTools(),
          callTool: async (name, args) => {
            const answer = await client.request("tools/call", { name, arguments: args });
            if (answer.error !== undefined) return failure(new Error(answer.error));
            const { _meta: _ignored, ...result } = answer.result ?? {};
            return {
              content: Array.isArray(result.content) ? result.content : [],
              ...(result.isError === true ? { isError: true } : {}),
              ...(result.structuredContent !== undefined
                ? { structuredContent: result.structuredContent }
                : {}),
            };
          },
        },
      };
    },
    hosted: async () => {
      // The sign-in is read on every reach, so a login, a relink or a logout
      // while the server runs takes effect on the next call.
      const { currentSecret } = await import("./cli-agent.js");
      let secret: string | undefined;
      try {
        secret = currentSecret();
      } catch (error) {
        log(`Serving the engine on this computer alone: ${(error as Error).message}`);
      }
      if (!secret) {
        hosted = undefined;
        return undefined;
      }
      if (hosted?.secret !== secret) hosted = { secret, source: signedIn() };
      const kept = hosted;
      const source = await kept.source;
      if (!source && hosted === kept) hosted = undefined;
      return source;
    },
    start: async (options, startLog) => {
      const { startGame } = await import("./cli-first-run.js");
      const started = await startGame(
        { name: options.name, ...(options.offline ? { offline: true } : {}) },
        context,
        startLog,
      );
      // Every later call of this server reaches the engine it started.
      if (started.local) process.env[ENGINE_ENV] = options.name;
      return started.result;
    },
    publish: async (options, publishLog) => {
      const { engineClient, assertPublishable, publishOn } = await import("./cli-first-run.js");
      const { client, local } = await engineClient(context, () => {});
      try {
        if (local) assertPublishable(local);
        return await publishOn(client, local, options, publishLog);
      } finally {
        await client.close();
      }
    },
    close: async () => {
      const { closeEngines } = await import("./cli-remote.js");
      return await closeEngines({}, context);
    },
    savedTools: () => savedEngineTools(),
    saveTools: (tools) => saveEngineTools(tools),
    defaultName: () => defaultGameName(),
  };
}

/** Serve MCP on stdin and stdout until the host closes stdin. */
export async function runMcpCli(args: string[], context: string | undefined): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(MCP_HELP);
    return;
  }
  if (args.length) throw new Error(`Unexpected argument: ${args[0]}\nUsage: zero mcp`);
  // stdout carries the protocol alone; everything said goes to stderr.
  const log = (line: string) => {
    process.stderr.write(`zero mcp: ${line}\n`);
  };
  const server = new ZeroMcpServer(
    cliDeps(context, log),
    (message) => {
      process.stdout.write(JSON.stringify(message) + "\n");
    },
    log,
  );
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch (error) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${(error as Error).message}` },
        }) + "\n",
      );
      continue;
    }
    // Requests run side by side: a long call never holds up a ping or a list.
    const handled = server.handle(message).catch((error) => log((error as Error).message));
    pending.add(handled);
    void handled.finally(() => pending.delete(handled));
  }
  await Promise.all(pending);
}
