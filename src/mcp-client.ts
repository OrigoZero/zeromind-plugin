// The smallest MCP client that can call a tool on ZeroMind's `/mcp`.
//
// `initialize`, then `tools/call`, over streamable HTTP: one POST per
// message, the session id echoed from the initialize response on every
// later request. It exists so the CLI can reach a world's engine with the
// same credential and the same server every harness uses.

import type { Dispatcher, Response } from "undici";
import { newDispatcher, request } from "./network.js";
import type { HostedTool } from "./tool-names.js";
import { VERSION } from "./zeromind-client.js";

/** The protocol revision this client speaks. */
export const PROTOCOL_VERSION = "2025-06-18";

/** What a tool answered: its text content, and whether it refused. */
export type ToolOutcome = {
  text: string;
  isError: boolean;
  content?: unknown[];
  structuredContent?: unknown;
};

type JsonRpcMessage = {
  id?: number | string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    structuredContent?: unknown;
    tools?: unknown[];
  };
  error?: { code: number; message: string };
};

/** Read one JSON-RPC message from a response that is either JSON or SSE. */
const readMessage = async (res: Response, id: number): Promise<JsonRpcMessage> => {
  const raw = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    return JSON.parse(raw) as JsonRpcMessage;
  }
  const messages: JsonRpcMessage[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice("data:".length).trim();
    if (payload) messages.push(JSON.parse(payload) as JsonRpcMessage);
  }
  const mine = messages.find((m) => m.id === id);
  if (mine) return mine;
  throw new Error(`the event stream carried no answer to request ${id}`);
};

/** A refusal by status, so a caller can tell a missing session from a bad request. */
class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Tools that choose or release the engine themselves, so a call of one names no pinned engine. */
const CHOOSING_TOOLS = new Set([
  "session.connect",
  "world.connect",
  "world.disconnect",
  "world.launch",
  "world.open",
  "session.list",
]);

export class McpHttpClient {
  private sessionId?: string;
  private initialized = false;
  private nextId = 1;
  // Its own connection pool, so `close()` can end every socket it opened:
  // a keep-alive connection left on the shared dispatcher outlives the work
  // and holds the CLI's event loop open after the last call.
  private readonly agent: Dispatcher = newDispatcher();

  constructor(
    private readonly url: string,
    private readonly bearer: string,
    private readonly harness = "zeromind-cli",
    private readonly conversation?: string,
    /**
     * The engine every call but one of {@link CHOOSING_TOOLS} names
     * (`X-ZM-Engine-Session`): the service runs the call there or refuses it
     * naming the engine.
     */
    readonly engineSession?: string,
  ) {}

  private headers(tool?: string): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${this.bearer}`,
      "X-ZM-Harness": this.harness,
      "MCP-Protocol-Version": PROTOCOL_VERSION,
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.engineSession && !(tool && CHOOSING_TOOLS.has(tool)))
      headers["X-ZM-Engine-Session"] = this.engineSession;
    return headers;
  }

  private async post(body: unknown, tool?: string): Promise<Response> {
    const res = await request(this.url, {
      method: "POST",
      headers: this.headers(tool),
      body: JSON.stringify(body),
      dispatcher: this.agent,
    });
    if (res.status === 401) {
      throw new Error(
        `${this.url} rejected this machine's credential (401); run \`zeromind login\` or \`zeromind link\` and try again`,
      );
    }
    if (!res.ok)
      throw new HttpStatusError(
        res.status,
        `${this.url} answered ${res.status}: ${await res.text()}`,
      );
    return res;
  }

  /**
   * Send a request on the conversation named in `_meta`, which the server keys its state on, and
   * open a transport session only when the server asks for one (a 400 or 404 before any session
   * exists). A request refused that way ran nothing, so sending it again is safe.
   */
  private async request(body: unknown, tool?: string): Promise<Response> {
    try {
      return await this.post(body, tool);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (this.initialized || (status !== 400 && status !== 404)) throw error;
      await this.initialize();
      return await this.post(body, tool);
    }
  }

  /** Open the session: `initialize`, keep the session id, say we're ready. */
  async initialize(): Promise<void> {
    const id = this.nextId++;
    const res = await this.post({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        ...(this.conversation ? { _meta: { threadId: this.conversation } } : {}),
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "zeromind-cli", version: VERSION },
      },
    });
    const sessionId = res.headers.get("mcp-session-id");
    if (sessionId) this.sessionId = sessionId;
    const message = await readMessage(res, id);
    if (message.error) throw new Error(`initialize: ${message.error.message}`);
    this.initialized = true;
    // The body is empty, and reading it is what returns the connection to
    // the pool instead of leaving it open until the agent is closed.
    const ack = await this.post({ jsonrpc: "2.0", method: "notifications/initialized" });
    await ack.text();
  }

  /** End every connection this client opened. */
  async close(): Promise<void> {
    await this.agent.close();
  }

  /** Call one of the tools this CLI knows. A refusal comes back as `isError` with the server's text. */
  async callTool(name: HostedTool, args: Record<string, unknown>): Promise<ToolOutcome> {
    return this.callNamed(name, args);
  }

  /** Call the tool a person or an MCP host named, whatever it is. */
  async callNamed(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const id = this.nextId++;
    const res = await this.request(
      {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          ...(this.conversation ? { _meta: { threadId: this.conversation } } : {}),
        },
      },
      name,
    );
    const message = await readMessage(res, id);
    if (message.error) return { text: message.error.message, isError: true };
    const text = (message.result?.content ?? [])
      .map((part) => part.text)
      .filter((part): part is string => typeof part === "string")
      .join("\n");
    return {
      text,
      isError: message.result?.isError === true,
      content: message.result?.content,
      structuredContent: message.result?.structuredContent,
    };
  }

  async listTools(): Promise<unknown[]> {
    const id = this.nextId++;
    const res = await this.request({
      jsonrpc: "2.0",
      id,
      method: "tools/list",
      params: this.conversation ? { _meta: { threadId: this.conversation } } : {},
    });
    const message = await readMessage(res, id);
    if (message.error) throw new Error(message.error.message);
    return message.result?.tools ?? [];
  }
}
