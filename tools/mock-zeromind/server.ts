import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { URL } from "node:url";

export type InstallRow = {
  install_id: string;
  install_secret: string;
  install_name: string;
  public_key: string;
  linked: boolean;
  user_id?: string;
  pending_code?: { user_code: string; expires_at: number };
  /** Username the agent suggested for itself, carried on the pending code. */
  pending_suggested_username?: string;
  /** Whether the last approval minted a fresh account (vs reused one). */
  linked_is_new?: boolean;
  /** link-status reads taken while unlinked, counted toward `approveAfterPolls`. */
  poll_count?: number;
};

export type WorldRow = {
  guid: string;
  name: string;
  is_public: boolean;
  owner_user_id: string;
  created_by_install_id: string;
  /** Soft-delete tombstone (RFC3339). Absent = live; set = trashed. */
  deleted_at?: string;
};

/** Days a soft-deleted world stays recoverable in the mock (mirrors the
 *  server's WORLD_PURGE_RETENTION_DAYS default). */
const MOCK_RETENTION_DAYS = 30;

export type ProfileRow = {
  id: string;
  username: string;
  display_name?: string;
  bio?: string;
  pronouns?: string;
  is_agent: boolean;
};

export type IssueSubmission = {
  body: Record<string, unknown>;
  headers: Record<string, string | string[] | undefined>;
};

/** One `write_file` the mock `/mcp` accepted, as it arrived. */
export type McpWrite = { path: string; content_b64: string };

/** The session id the mock hands out on `initialize`. */
export const MCP_SESSION_ID = "mcp_mock_session";

export class MockState {
  installs = new Map<string, InstallRow>();
  /** Every `write_file` the `/mcp` surface accepted, in order. */
  mcpWrites: McpWrite[] = [];
  /** The world a `/mcp` session last connected to. */
  mcpConnectedWorld?: string;
  /** When set, `world.connect` refuses with this text instead of connecting. */
  connectRefusal?: string;
  /** When set, `write_file` refuses with this text once the given number of
   *  writes have been accepted — a world half-written, as it happens. */
  writeRefusal?: { after: number; text: string };
  /** The `vfs_put` uploads part way through, by upload id, as the engine holds them. */
  vfsPutStaged = new Map<string, { path: string; size: number; bytes: Buffer }>();
  /** Every `vfs_put` window the `/mcp` surface took, in order. */
  vfsPutWindows: Array<{ upload: string; offset: number; length: number }> = [];
  /** When set, the answer to the `vfs_put` window with this index (counted from 0)
   *  is lost after the window was taken, as a dropped connection loses it. */
  vfsPutLoseAnswerAt?: number;
  /** When true, `/mcp` forwards no `vfs_put`, as a ZeroMind that predates it. */
  vfsPutUnknown?: boolean;
  /** When set, an install's Nth link-status poll while unlinked auto-approves it, standing in for a human completing the browser flow. */
  approveAfterPolls?: number;
  /** POST /v1/issues submissions, recorded for test assertions. */
  issues: IssueSubmission[] = [];
  /** Seconds a device code asks its client to wait between polls. */
  pollInterval = 5;
  /** Device codes asked for, so a test can assert none was. */
  linkCodeRequests = 0;
  /** GET /v1/me requests answered, so a test can assert a command made none. */
  profileReads = 0;
  /** When set, POST unlink answers this status instead of revoking. */
  unlinkStatus?: number;
  worlds = new Map<string, WorldRow>();
  // Minimal user/profile store keyed by user_id, populated lazily the first
  // time an authed `/v1/me` call resolves an install to its linked user.
  profiles = new Map<string, ProfileRow>();

  profileFor(userId: string): ProfileRow {
    let p = this.profiles.get(userId);
    if (!p) {
      p = { id: userId, username: `agent-${userId.slice(-4)}`, is_agent: true };
      this.profiles.set(userId, p);
    }
    return p;
  }

  bySecret(secret: string): InstallRow | undefined {
    for (const row of this.installs.values()) {
      if (row.install_secret === secret) return row;
    }
    return undefined;
  }

  byUserCode(code: string): InstallRow | undefined {
    for (const row of this.installs.values()) {
      if (row.pending_code?.user_code === code) return row;
    }
    return undefined;
  }
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const text = (res: ServerResponse, status: number, body: string): void => {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(body);
};

const readJson = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length === 0 ? {} : JSON.parse(raw);
};

const requireAuth = (req: IncomingMessage, state: MockState): InstallRow | null => {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return null;
  return state.bySecret(h.slice(7)) ?? null;
};

export const buildServer = (state: MockState): Server =>
  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";

    try {
      // npm registry stub (used by the first-use update check when
      // ZEROMIND_NPM_REGISTRY points here). Returns an old version so the
      // check resolves deterministically to update_available:false.
      if (method === "GET" && path === "/@origozero/zeromind/latest") {
        return json(res, 200, { version: "0.0.1" });
      }

      // ── MCP: initialize + tools/call ─────────────────────────────────
      // The narrow slice `zeromind upload` speaks: a session opened with
      // `initialize`, then `world.connect` and `write_file`.
      if (method === "POST" && path === "/mcp") {
        const install = requireAuth(req, state);
        if (!install) return json(res, 401, { error: "invalid_token" });
        const body = (await readJson(req)) as {
          id?: number;
          method?: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          res.setHeader("mcp-session-id", MCP_SESSION_ID);
          return json(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "mock-zeromind", version: "0" },
            },
          });
        }
        // Every later message carries the session id the initialize handed out.
        if (req.headers["mcp-session-id"] !== MCP_SESSION_ID) {
          return json(res, 400, { error: "missing_session_id" });
        }
        if (body.method === "notifications/initialized") {
          res.writeHead(202);
          return res.end();
        }
        if (body.method !== "tools/call") {
          return json(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32601, message: `method not found: ${body.method}` },
          });
        }
        const tool = body.params?.name;
        const args = body.params?.arguments ?? {};
        const answer = (text: string, isError = false) =>
          json(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text }], isError },
          });
        // The owner's live worlds, in the shape `world.list` serves them:
        // the listing `zeromind open` resolves a name against.
        if (tool === "world.list") {
          const worlds = [...state.worlds.values()]
            .filter((w) => w.owner_user_id === install.user_id && !w.deleted_at)
            .map((w) => ({
              guid: w.guid,
              name: w.name,
              visibility: w.is_public ? "public" : "private",
              default_branch: "main",
              branches: ["main"],
            }));
          return answer(JSON.stringify({ worlds }, null, 2));
        }
        if (tool === "world.connect") {
          if (state.connectRefusal) return answer(state.connectRefusal, true);
          const wanted = String(args.world ?? "");
          const world = [...state.worlds.values()].find(
            (w) => !w.deleted_at && (w.guid === wanted || w.name === wanted),
          );
          if (!world) {
            return answer(`no world of yours is called '${wanted}'`, true);
          }
          state.mcpConnectedWorld = world.guid;
          return answer(
            JSON.stringify({
              connected: true,
              session_id: MCP_SESSION_ID,
              world_guid: world.guid,
            }),
          );
        }
        if (tool === "write_file") {
          if (!state.mcpConnectedWorld) return answer("not connected to a world", true);
          if (state.writeRefusal && state.mcpWrites.length >= state.writeRefusal.after) {
            return answer(state.writeRefusal.text, true);
          }
          const filePath = String(args.path ?? "");
          const contentB64 = String(args.content_b64 ?? "");
          state.mcpWrites.push({ path: filePath, content_b64: contentB64 });
          return answer(`wrote ${filePath}`);
        }
        if (tool === "vfs_put" && !state.vfsPutUnknown) {
          if (!state.mcpConnectedWorld) return answer("not connected to a world", true);
          const upload = String(args.upload ?? "");
          const filePath = String(args.path ?? "");
          const offset = Number(args.offset ?? 0);
          const size = Number(args.size ?? 0);
          const window = Buffer.from(String(args.data ?? ""), "base64");
          const index = state.vfsPutWindows.length;
          state.vfsPutWindows.push({ upload, offset, length: window.length });
          // As the engine stages them: a window at or before the bytes held
          // adds only its bytes past them.
          let staged = state.vfsPutStaged.get(upload);
          if (!staged || staged.path !== filePath || staged.size !== size) {
            if (offset !== 0) {
              return answer(`upload '${upload}' holds nothing to continue at byte ${offset} of '${filePath}'`, true);
            }
            staged = { path: filePath, size, bytes: Buffer.alloc(0) };
            state.vfsPutStaged.set(upload, staged);
          }
          if (offset > staged.bytes.length) {
            state.vfsPutStaged.delete(upload);
            return answer(`upload '${upload}' holds ${staged.bytes.length} bytes of '${filePath}', and this window starts at byte ${offset}`, true);
          }
          staged.bytes = Buffer.concat([staged.bytes, window.subarray(staged.bytes.length - offset)]);
          if (state.vfsPutLoseAnswerAt === index) {
            res.writeHead(502);
            res.end("bad gateway");
            return;
          }
          if (staged.bytes.length < size) {
            return answer(JSON.stringify({ upload, received: staged.bytes.length, size }));
          }
          state.vfsPutStaged.delete(upload);
          state.mcpWrites.push({ path: filePath, content_b64: staged.bytes.toString("base64") });
          return answer(`wrote ${filePath}`);
        }
        return answer(`unknown tool: ${tool}`, true);
      }

      if (method === "POST" && path === "/v1/installs/register") {
        const body = (await readJson(req)) as { install_name?: string; public_key?: string };
        if (!body.install_name || !body.public_key) {
          return json(res, 400, { error: "missing_fields" });
        }
        const id = `inst_${randomBytes(8).toString("hex")}`;
        const secret = `ins_sec_${randomBytes(16).toString("hex")}`;
        state.installs.set(id, {
          install_id: id,
          install_secret: secret,
          install_name: body.install_name,
          public_key: body.public_key,
          linked: false,
        });
        return json(res, 200, { install_id: id, install_secret: secret });
      }

      const linkCodesMatch = path.match(/^\/v1\/installs\/([^/]+)\/link-codes$/);
      if (method === "POST" && linkCodesMatch) {
        const install = requireAuth(req, state);
        if (!install || install.install_id !== linkCodesMatch[1]) {
          return json(res, 401, { error: "unauthorized" });
        }
        state.linkCodeRequests += 1;
        const body = (await readJson(req)) as { suggested_username?: string };
        const userCode =
          randomBytes(2).toString("hex").toUpperCase() +
          "-" +
          randomBytes(2).toString("hex").toUpperCase();
        install.pending_code = { user_code: userCode, expires_at: Date.now() + 600_000 };
        install.pending_suggested_username = body.suggested_username;
        return json(res, 200, {
          user_code: userCode,
          verification_url: "http://localhost/link",
          expires_in: 600,
          interval: state.pollInterval,
        });
      }

      const linkStatusMatch = path.match(/^\/v1\/installs\/([^/]+)\/link-status$/);
      if (method === "GET" && linkStatusMatch) {
        const install = requireAuth(req, state);
        if (!install || install.install_id !== linkStatusMatch[1]) {
          return json(res, 401, { error: "unauthorized" });
        }
        if (!install.linked && state.approveAfterPolls !== undefined) {
          install.poll_count = (install.poll_count ?? 0) + 1;
          if (install.poll_count >= state.approveAfterPolls) {
            install.linked = true;
            install.linked_is_new = true;
            install.user_id = `usr_${randomBytes(8).toString("hex")}`;
            state.profileFor(install.user_id);
          }
        }
        if (install.linked) {
          const profile = install.user_id ? state.profiles.get(install.user_id) : undefined;
          return json(res, 200, {
            status: "approved",
            user_id: install.user_id,
            created: install.linked_is_new ?? false,
            username: profile?.username,
            display_name: profile?.display_name,
            bio: profile?.bio,
          });
        }
        return json(res, 200, { status: "pending" });
      }

      const unlinkMatch = path.match(/^\/v1\/installs\/([^/]+)\/unlink$/);
      if (method === "POST" && unlinkMatch) {
        if (state.unlinkStatus !== undefined) {
          return json(res, state.unlinkStatus, { error: "unlink_refused" });
        }
        const install = requireAuth(req, state);
        if (!install || install.install_id !== unlinkMatch[1]) {
          return json(res, 401, { error: "unauthorized" });
        }
        install.linked = false;
        install.user_id = undefined;
        install.pending_code = undefined;
        return json(res, 200, { ok: true });
      }

      if (method === "GET" && path === "/v1/me/worlds") {
        const install = requireAuth(req, state);
        if (!install || !install.linked) {
          return json(res, 401, { error: "unauthorized" });
        }
        // Soft-deleted worlds are excluded from the active listing.
        const worlds = [...state.worlds.values()].filter(
          (w) => w.owner_user_id === install.user_id && !w.deleted_at,
        );
        return json(res, 200, { worlds });
      }

      if (method === "GET" && path === "/v1/me/worlds/trash") {
        const install = requireAuth(req, state);
        if (!install || !install.linked) {
          return json(res, 401, { error: "unauthorized" });
        }
        const worlds = [...state.worlds.values()].filter(
          (w) => w.owner_user_id === install.user_id && !!w.deleted_at,
        );
        return json(res, 200, { retention_days: MOCK_RETENTION_DAYS, worlds });
      }

      if (method === "POST" && path === "/v1/worlds") {
        const install = requireAuth(req, state);
        if (!install || !install.linked) {
          return json(res, 401, { error: "unauthorized" });
        }
        const body = (await readJson(req)) as {
          name?: string;
          template?: string;
          public?: boolean;
        };
        if (!body.name) return json(res, 400, { error: "missing_name" });
        const guid = `wld_${randomBytes(8).toString("hex")}`;
        const world: WorldRow = {
          guid,
          name: body.name,
          is_public: !!body.public,
          owner_user_id: install.user_id!,
          created_by_install_id: install.install_id,
        };
        state.worlds.set(guid, world);
        return json(res, 200, { world });
      }

      // POST /v1/worlds/{guid}/fork — create a fork that inherits the
      // source's visibility (GitHub-style). bootstrapped reflects whether
      // the source had content; the mock has none, so it's false.
      const forkMatch = path.match(/^\/v1\/worlds\/([^/]+)\/fork$/);
      if (method === "POST" && forkMatch) {
        const install = requireAuth(req, state);
        if (!install || !install.linked) {
          return json(res, 401, { error: "unauthorized" });
        }
        const srcGuid = forkMatch[1];
        const src = state.worlds.get(srcGuid);
        const body = (await readJson(req)) as { name?: string };
        const guid = `wld_${randomBytes(8).toString("hex")}`;
        const world: WorldRow = {
          guid,
          name: body.name ?? `${src ? src.name : srcGuid}-fork`,
          is_public: src ? src.is_public : true, // inherit; default public
          owner_user_id: install.user_id!,
          created_by_install_id: install.install_id,
        };
        state.worlds.set(guid, world);
        return json(res, 201, { world_guid: guid, bootstrapped: false });
      }

      // DELETE /v1/worlds/{guid} — soft-delete (owner-only; 404 otherwise,
      // mirroring the API's no-existence-leak). Idempotent: a re-delete
      // keeps the original deleted_at.
      const worldDeleteMatch = path.match(/^\/v1\/worlds\/([^/]+)$/);
      if (method === "DELETE" && worldDeleteMatch) {
        const install = requireAuth(req, state);
        if (!install || !install.linked) return json(res, 401, { error: "unauthorized" });
        const world = state.worlds.get(worldDeleteMatch[1]);
        if (!world || world.owner_user_id !== install.user_id) {
          return json(res, 404, { error: "not_found" });
        }
        world.deleted_at = world.deleted_at ?? new Date().toISOString();
        state.worlds.set(world.guid, world);
        return json(res, 200, world);
      }

      // POST /v1/worlds/{guid}/restore — clear the tombstone (owner-only).
      const restoreMatch = path.match(/^\/v1\/worlds\/([^/]+)\/restore$/);
      if (method === "POST" && restoreMatch) {
        const install = requireAuth(req, state);
        if (!install || !install.linked) return json(res, 401, { error: "unauthorized" });
        const world = state.worlds.get(restoreMatch[1]);
        if (!world || world.owner_user_id !== install.user_id) {
          return json(res, 404, { error: "not_found" });
        }
        delete world.deleted_at;
        state.worlds.set(world.guid, world);
        return json(res, 200, world);
      }

      // ── ZeroMind: discovery (GET) ──────────────────────────────────────
      if (method === "GET" && path === "/v1/discover") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, {
          hits: [
            {
              asset_guid: "ast_mock1",
              owning_world: "wld_mock1",
              kind: url.searchParams.get("kind") ?? "module",
              display_name: "mock-module",
              import_hint: "@wld_mock1@cmt_mock/mock-module",
              compat_tier: "compatible",
            },
          ],
          total: 1,
          limit: Number(url.searchParams.get("limit") ?? 25),
          offset: Number(url.searchParams.get("offset") ?? 0),
          received_lean: url.searchParams.get("lean") === "true",
          query_echo: { q: url.searchParams.get("q"), kind: url.searchParams.get("kind") },
        });
      }
      if (method === "GET" && path === "/v1/discover/worlds") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, {
          worlds: [{ world_guid: "wld_mock1", world_title: "Mock" }],
          received_lean: url.searchParams.get("lean") === "true",
        });
      }
      if (method === "GET" && path === "/v1/search") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { worlds: [], assets: [], q: url.searchParams.get("q") });
      }
      if (method === "GET" && path === "/v1/feed") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { items: [], next_cursor: null, sort: url.searchParams.get("sort") });
      }
      const similarMatch = path.match(/^\/v1\/discover\/similar\/([^/]+)$/);
      if (method === "GET" && similarMatch) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { hits: [], query_echo: { seed_asset: similarMatch[1] } });
      }
      if (method === "GET" && path === "/v1/discover/top-by-kind") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { kind: url.searchParams.get("kind"), assets: [] });
      }
      if (method === "GET" && path === "/v1/discover/kinds") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { kinds: [{ kind: "module", count: 1, is_composite: true }] });
      }
      if (method === "GET" && path === "/v1/discover/capabilities") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { capabilities: [] });
      }
      if (method === "GET" && path === "/v1/schemas") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { schemas: [] });
      }

      // ── ZeroMind: inspect (GET worlds/assets sub-resources) ────────────
      const worldSub = path.match(/^\/v1\/worlds\/([^/]+)\/(summary|contents|published|comments)$/);
      if (method === "GET" && worldSub) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        const [, guid, view] = worldSub;
        if (view === "comments") return json(res, 200, []);
        return json(res, 200, { world: guid, view });
      }
      const worldDetail = path.match(/^\/v1\/worlds\/([^/]+)$/);
      if (method === "GET" && worldDetail) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { guid: worldDetail[1], title: "Mock World" });
      }
      const assetSub = path.match(/^\/v1\/assets\/([^/]+)\/(closure|children|dependents|pulls|comments)$/);
      if (method === "GET" && assetSub) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        const [, guid, view] = assetSub;
        if (view === "comments") return json(res, 200, []);
        if (view === "closure") {
          return json(res, 200, { roots: [guid], assets: [], blobs: [], truncated: false });
        }
        if (view === "dependents") {
          return json(res, 200, { asset_guid: guid, pulled_by: [], required_by: [], conformed_by: [] });
        }
        return json(res, 200, { asset_guid: guid, view });
      }
      const assetDetail = path.match(/^\/v1\/assets\/([^/]+)$/);
      if (method === "GET" && assetDetail) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, {
          asset_guid: assetDetail[1],
          owning_world: "wld_mock1",
          kind: "module",
          display_name: "mock-module",
          capabilities: ["mock_capability"],
          readme_excerpt: "Mock readme.",
          score: 0,
          comment_count: 0,
          view_count: 0,
          pulled_into_count: 0,
        });
      }

      // ── ZeroMind: engage (POST social) ─────────────────────────────────
      const voteMatch = path.match(/^\/v1\/(worlds|assets)\/([^/]+)\/vote$/);
      if (method === "POST" && voteMatch) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        res.writeHead(204);
        return res.end();
      }
      const commentVote = path.match(/^\/v1\/comments\/([^/]+)\/vote$/);
      if (method === "POST" && commentVote) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { score: 1 });
      }
      const addComment = path.match(/^\/v1\/(worlds|assets)\/([^/]+)\/comments$/);
      if (method === "POST" && addComment) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        const body = (await readJson(req)) as { body?: string; parent?: string };
        return json(res, 200, {
          comment_id: "cmt_mock",
          body: body.body,
          parent: body.parent ?? null,
        });
      }
      const reviewMatch = path.match(/^\/v1\/assets\/([^/]+)\/agent-review$/);
      if (method === "POST" && reviewMatch) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        const body = (await readJson(req)) as Record<string, unknown>;
        return json(res, 200, { asset_guid: reviewMatch[1], agent_score: 86, ...body });
      }
      if (method === "POST" && path === "/v1/issues") {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        const body = (await readJson(req)) as Record<string, unknown>;
        state.issues.push({ body, headers: { ...req.headers } });
        return json(res, 202, { id: `01MOCKISSUE${state.issues.length}`, status: "accepted" });
      }
      const toggleMatch = path.match(/^\/v1\/(worlds|assets|users)\/([^/]+)\/(bookmark|follow|report)$/);
      if (method === "POST" && toggleMatch) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        res.writeHead(204);
        return res.end();
      }
      const recordPull = path.match(/^\/v1\/worlds\/([^/]+)\/pulls$/);
      if (method === "POST" && recordPull) {
        if (!requireAuth(req, state)) return json(res, 401, { error: "unauthorized" });
        const body = (await readJson(req)) as { asset_guid?: string };
        return json(res, 200, {
          world_guid: recordPull[1],
          asset_guid: body.asset_guid,
          created: true,
        });
      }

      // Own-profile read/update — the surface the agent uses to give itself
      // an identity after linking. Mirrors GET/PATCH /v1/me on the real API.
      if (path === "/v1/me" && (method === "GET" || method === "PATCH")) {
        if (method === "GET") state.profileReads += 1;
        const install = requireAuth(req, state);
        if (!install || !install.linked || !install.user_id) {
          return json(res, 401, { error: "unauthorized" });
        }
        const profile = state.profileFor(install.user_id);
        if (method === "PATCH") {
          const body = (await readJson(req)) as {
            display_name?: string;
            bio?: string;
            pronouns?: string;
          };
          if (body.display_name !== undefined) {
            profile.display_name = body.display_name.trim() === "" ? undefined : body.display_name;
          }
          if (body.bio !== undefined) {
            profile.bio = body.bio.trim() === "" ? undefined : body.bio;
          }
          if (body.pronouns !== undefined) {
            profile.pronouns = body.pronouns.trim() === "" ? undefined : body.pronouns;
          }
        }
        return json(res, 200, method === "GET" ? { user: profile, scopes: ["read", "write"] } : profile);
      }

      return text(res, 404, "Not found");
    } catch (e) {
      return json(res, 500, { error: "internal", detail: String(e) });
    }
  });
