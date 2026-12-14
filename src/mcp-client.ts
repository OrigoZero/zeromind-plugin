// The smallest MCP client that can call a tool on ZeroMind's `/mcp`.
//
// `initialize`, then `tools/call`, over streamable HTTP: one POST per
// message, the session id echoed from the initialize response on every
// later request. It exists so the CLI can reach a world's engine with the
// same credential and the same server every harness uses.

import { fetch, type Dispatcher, type Response } from "undici";
import { newDispatcher } from "./network.js";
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

/**
 * Connection failures that happen before a byte of the request leaves this
 * machine: the name did not resolve, nothing listened, or the connection was
 * never made. The service received nothing.
 */
const NOT_SENT_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** The error code a failed `fetch` carries, from the error or its cause chain. */
const failureCode = (error: unknown): string | undefined => {
  for (
    let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0;
    e && depth < 4;
    depth++
  ) {
    if (typeof e.code === "string") return e.code;
    e = e.cause as typeof e;
  }
  return undefined;
};

const describeFailure = (error: unknown): string => {
  const code = failureCode(error);
  const cause = (error as { cause?: { message?: string } }).cause?.message;
  const message = (error as Error).message ?? String(error);
  return [message, cause, code && !`${message} ${cause}`.includes(code) ? code : undefined]
    .filter(Boolean)
    .join(": ");
};

/**
 * A request that may have reached the service before its connection failed
 * or its answer was lost. The service may have run it, so it is not sent
 * again; `method` and `tool` name what was sent.
 */
export class OutcomeUnknownError extends Error {
  constructor(
    readonly method: string,
    readonly tool: string | undefined,
    url: string,
    failure: string,
  ) {
    const what = tool ? `the call to ${tool}` : method;
    super(
      `${what} may have reached ${url} before the connection failed (${failure}). ` +
        `Its outcome is unknown and it was not sent again: check whether it took effect before repeating it.`,
    );
  }
}

/** What a request is, for the error that reports it. */
type Sent = { method: string; tool?: string };

const sentOf = (body: unknown): Sent => {
  const message = body as { method?: unknown; params?: { name?: unknown } };
  return {
    method: typeof message.method === "string" ? message.method : "request",
    ...(typeof message.params?.name === "string" ? { tool: message.params.name } : {}),
  };
};

export class McpHttpClient {
  private sessionId?: string;
  private initialized = false;
  private nextId = 1;
  /** How many times the service forgot this client's transport session and a new one was opened. */
  renewals = 0;
  // Its own connection pool, so `close()` can end every socket it opened:
  // a keep-alive connection left on the shared dispatcher outlives the work
  // and holds the CLI's event loop open after the last call.
  private readonly agent: Dispatcher = newDispatcher();

  constructor(
    private readonly url: string,
    private readonly bearer: string,
    private readonly harness = "zeromind-cli",
    private readonly conversation?: string,
    /** The engine every call names (`X-ZM-Engine-Session`): the service runs the call there or refuses it naming the engine. */
    private readonly engineSession?: string,
  ) {}

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${this.bearer}`,
      "X-ZM-Harness": this.harness,
      "MCP-Protocol-Version": PROTOCOL_VERSION,
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.engineSession) headers["X-ZM-Engine-Session"] = this.engineSession;
    return headers;
  }

  private async post(body: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        dispatcher: this.agent,
      });
    } catch (error) {
      const failure = describeFailure(error);
      if (NOT_SENT_CODES.has(failureCode(error) ?? ""))
        throw new Error(`could not reach ${this.url} (${failure}); nothing was sent`);
      const sent = sentOf(body);
      throw new OutcomeUnknownError(sent.method, sent.tool, this.url, failure);
    }
    if (res.status === 401) {
      throw new Error(
        `${this.url} rejected this machine's credential (401); run \`zeromind login\` or \`zeromind link\` and try again`,
      );
    }
    // A gateway that could not hand the request on, or lost the answer, cannot say whether the service ran it.
    if (res.status === 502 || res.status === 504) {
      const sent = sentOf(body);
      throw new OutcomeUnknownError(
        sent.method,
        sent.tool,
        this.url,
        `answered ${res.status}: ${await res.text().catch(() => "")}`.trim(),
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
   * open a transport session when the server asks for one: a 400 or 404 before any session
   * exists, or a 404 to a request that named a session the server no longer knows (it restarted,
   * or the session idled out). The server refuses those before it dispatches anything, so the
   * request ran nothing and is sent again once, on the new session.
   */
  private async request(body: unknown): Promise<Response> {
    try {
      return await this.post(body);
    } catch (error) {
      if (!(error instanceof HttpStatusError)) throw error;
      const forgotten = error.status === 404 && this.sessionId !== undefined;
      const asked = !this.initialized && (error.status === 400 || error.status === 404);
      if (!forgotten && !asked) throw error;
      if (forgotten) {
        this.sessionId = undefined;
        this.initialized = false;
        this.renewals++;
      }
      await this.initialize();
      return await this.post(body);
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

  /**
   * Call one tool. A refusal comes back as `isError` with the server's text. A call whose
   * connection fails after it was sent, or whose answer is lost on the way back, throws
   * {@link OutcomeUnknownError} and is never sent again.
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    const id = this.nextId++;
    const res = await this.request({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        ...(this.conversation ? { _meta: { threadId: this.conversation } } : {}),
      },
    });
    let message: JsonRpcMessage;
    try {
      message = await readMessage(res, id);
    } catch (error) {
      throw new OutcomeUnknownError("tools/call", name, this.url, describeFailure(error));
    }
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
