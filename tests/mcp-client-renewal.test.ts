// The hosted connection forgets a transport session when the service restarts
// or the session idles out, and answers the next request on it 404. A client
// opens a new session and sends that request again, since the refusal ran
// nothing. A request that may have reached the service before the connection
// failed is reported as outcome unknown and never sent again.
import { afterEach, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { McpHttpClient, OutcomeUnknownError } from "../src/mcp-client.js";

let server: Server | undefined;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  server = undefined;
});

type Seen = { method: string; session?: string; tool?: string };

/**
 * A service that keeps transport sessions the way ZeroMind's `/mcp` does:
 * `initialize` mints one, a request naming one it does not hold is answered
 * 404 before anything runs, and `forget()` drops them all, as a restart does.
 */
const service = async (
  answer: (seen: Seen, res: import("node:http").ServerResponse) => boolean = () => false,
) => {
  const sessions = new Set<string>();
  const seen: Seen[] = [];
  let minted = 0;
  let ran = 0;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const message = JSON.parse(raw) as {
        method: string;
        id?: number;
        params?: { name?: string };
      };
      const session = req.headers["mcp-session-id"] as string | undefined;
      const entry: Seen = {
        method: message.method,
        ...(session ? { session } : {}),
        ...(message.params?.name ? { tool: message.params.name } : {}),
      };
      seen.push(entry);
      if (message.method === "initialize") {
        const id = `session-${++minted}`;
        sessions.add(id);
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": id });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
        return;
      }
      if (session && !sessions.has(session)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: "unknown or expired Mcp-Session-Id; send `initialize` again" }),
        );
        return;
      }
      if (message.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      ran++;
      if (answer(entry, res)) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `ran ${ran}` }] },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}/mcp`,
    seen,
    ran: () => ran,
    forget: () => sessions.clear(),
  };
};

it("opens a new session when the service forgot the one it gave, and sends the call once more", async () => {
  const hosted = await service();
  const client = new McpHttpClient(hosted.url, "token", "zero-cli", "zero-cli:abc");
  await client.initialize();
  expect((await client.callTool("execute", { code: "return 1" })).text).toBe("ran 1");
  hosted.forget();
  expect((await client.callTool("execute", { code: "return 2" })).text).toBe("ran 2");
  expect((await client.callTool("execute", { code: "return 3" })).text).toBe("ran 3");
  await client.close();
  expect(client.renewals).toBe(1);
  expect(hosted.seen).toEqual([
    { method: "initialize" },
    { method: "notifications/initialized", session: "session-1" },
    { method: "tools/call", session: "session-1", tool: "execute" },
    // Refused at the session gate: it ran nothing.
    { method: "tools/call", session: "session-1", tool: "execute" },
    { method: "initialize" },
    { method: "notifications/initialized", session: "session-2" },
    { method: "tools/call", session: "session-2", tool: "execute" },
    { method: "tools/call", session: "session-2", tool: "execute" },
  ]);
  expect(hosted.ran()).toBe(3);
});

it("renews a session the service forgot again later, each time it forgets it", async () => {
  const hosted = await service();
  const client = new McpHttpClient(hosted.url, "token", "zero-cli", "zero-cli:abc");
  await client.initialize();
  for (let i = 1; i <= 3; i++) {
    hosted.forget();
    expect((await client.callTool("wait", { taskId: i })).text).toBe(`ran ${i}`);
  }
  await client.close();
  expect(client.renewals).toBe(3);
  expect(hosted.ran()).toBe(3);
});

it("reports a call whose connection drops after the service received it as outcome unknown, and never sends it again", async () => {
  const hosted = await service((seen, res) => {
    if (seen.tool !== "execute") return false;
    res.socket?.destroy();
    return true;
  });
  const client = new McpHttpClient(hosted.url, "token", "zero-cli", "zero-cli:abc");
  const failure = await client.callTool("execute", { code: "zm add ." }).catch((e: unknown) => e);
  await client.close();
  expect(failure).toBeInstanceOf(OutcomeUnknownError);
  expect((failure as Error).message).toContain("the call to execute may have reached");
  expect((failure as Error).message).toContain("not sent again");
  expect(hosted.seen.filter((s) => s.method === "tools/call")).toHaveLength(1);
  expect(hosted.ran()).toBe(1);
});

it("reports a call a gateway answered 502 as outcome unknown, and never sends it again", async () => {
  const hosted = await service((_seen, res) => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("bad gateway");
    return true;
  });
  const client = new McpHttpClient(hosted.url, "token", "zero-cli", "zero-cli:abc");
  const failure = await client.callTool("execute", { code: "return 1" }).catch((e: unknown) => e);
  await client.close();
  expect(failure).toBeInstanceOf(OutcomeUnknownError);
  expect((failure as Error).message).toContain("answered 502");
  expect(hosted.seen.filter((s) => s.method === "tools/call")).toHaveLength(1);
});

it("says nothing was sent when the service cannot be reached at all", async () => {
  const hosted = await service();
  const url = hosted.url;
  server!.closeAllConnections();
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  const client = new McpHttpClient(url, "token", "zero-cli", "zero-cli:abc");
  const failure = await client.callTool("execute", { code: "return 1" }).catch((e: unknown) => e);
  await client.close();
  expect(failure).not.toBeInstanceOf(OutcomeUnknownError);
  expect((failure as Error).message).toContain("nothing was sent");
});
