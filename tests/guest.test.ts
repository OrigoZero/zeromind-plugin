import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGuestWorld,
  guestSession,
  GuestRefused,
  leadingZeroBits,
  shareGuestWorld,
  solveMintProof,
  storedGuest,
  ZeroMindUnavailable,
} from "../src/guest.js";
import { statePath } from "../src/cli-state.js";

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

async function serve(handler: Handler): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => handler(req, body, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, server };
}

const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

const future = () => new Date(Date.now() + 30 * 86400_000).toISOString();

describe("guest", () => {
  let server: Server | undefined;
  beforeEach(() => {
    process.env.ZEROMIND_CONFIG_DIR = mkdtempSync(join(tmpdir(), "zm-guest-"));
  });
  afterEach(async () => {
    delete process.env.ZEROMIND_CONFIG_DIR;
    delete process.env.ZEROMIND_ISSUER;
    await new Promise((r) => (server ? server.close(r) : r(undefined)));
    server = undefined;
  });

  it("counts the zero bits a digest starts with", () => {
    expect(leadingZeroBits(Uint8Array.from([0, 0, 0x80]))).toBe(16);
    expect(leadingZeroBits(Uint8Array.from([0x0f]))).toBe(4);
    expect(leadingZeroBits(Uint8Array.from([0, 1]))).toBe(15);
    expect(leadingZeroBits(Uint8Array.from([0xff]))).toBe(0);
  });

  it("solves a mint proof ZeroMind can check", () => {
    const nonce = solveMintProof(12, 1_700_000_000);
    const digest = createHash("sha256").update(`zeromind-guest:1700000000:${nonce}`).digest();
    expect(leadingZeroBits(digest)).toBeGreaterThanOrEqual(12);
  });

  it("mints once, stores the guest for this user only, and reuses it", async () => {
    let mints = 0;
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((req, _body, res) => {
      if (req.url === "/v1/auth/guest") {
        mints++;
        return json(res, 200, { user_id: "g1", session_token: "ses_g1", expires_at: future() });
      }
      if (req.url === "/v1/me/guest") {
        expect(req.headers.authorization).toBe("Bearer ses_g1");
        return json(res, 200, { guest: true });
      }
      json(res, 404, {});
    }));
    const first = await guestSession(() => {});
    expect(first.minted).toBe(true);
    expect(statSync(statePath("guest.json")).mode & 0o777).toBe(0o600);
    const second = await guestSession(() => {});
    expect(second.minted).toBe(false);
    expect(second.guest.session_token).toBe("ses_g1");
    expect(mints).toBe(1);
  });

  it("mints again when ZeroMind no longer knows the stored guest", async () => {
    let mints = 0;
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((req, _body, res) => {
      if (req.url === "/v1/auth/guest") {
        mints++;
        return json(res, 200, { user_id: `g${mints}`, session_token: `ses_g${mints}`, expires_at: future() });
      }
      if (req.url === "/v1/me/guest") return json(res, 401, {});
      json(res, 404, {});
    }));
    await guestSession(() => {});
    const again = await guestSession(() => {});
    expect(again.minted).toBe(true);
    expect(again.guest.session_token).toBe("ses_g2");
  });

  it("answers a mint-rate refusal that asks for a proof with one", async () => {
    const bodies: string[] = [];
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((req, body, res) => {
      bodies.push(body);
      const sent = JSON.parse(body || "{}") as { proof?: { stamp: number; nonce: string } };
      if (!sent.proof)
        return json(res, 429, {
          error: { code: "GUEST_LIMIT", message: "too many", details: { limit: "mint_rate", proof: { bits: 8 } } },
        });
      const digest = createHash("sha256")
        .update(`zeromind-guest:${sent.proof.stamp}:${sent.proof.nonce}`)
        .digest();
      expect(leadingZeroBits(digest)).toBeGreaterThanOrEqual(8);
      json(res, 200, { user_id: "g", session_token: "ses_g", expires_at: future() });
    }));
    const lines: string[] = [];
    const { guest } = await guestSession((l) => lines.push(l));
    expect(guest.session_token).toBe("ses_g");
    expect(bodies).toHaveLength(2);
    // Both ask for a guest with no credits: the agent builds with its own model.
    for (const b of bodies) expect(JSON.parse(b).credits).toBe(false);
    expect(lines.join("\n")).toMatch(/proving/);
  });

  it("names a refusal that offers no proof by its limit", async () => {
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((_req, _body, res) =>
      json(res, 429, { error: { code: "GUEST_LIMIT", message: "too many guests", details: { limit: "mint_rate" } } }),
    ));
    const refused = await guestSession(() => {}).catch((e) => e);
    expect(refused).toBeInstanceOf(GuestRefused);
    expect(refused.limit).toBe("mint_rate");
  });

  it("calls a ZeroMind that does not answer, or answers 5xx, unavailable", async () => {
    process.env.ZEROMIND_ISSUER = "http://127.0.0.1:1";
    expect(await guestSession(() => {}).catch((e) => e)).toBeInstanceOf(ZeroMindUnavailable);
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((_req, _body, res) => json(res, 503, {})));
    expect(await guestSession(() => {}).catch((e) => e)).toBeInstanceOf(ZeroMindUnavailable);
  });

  it("makes and shares the guest's world with its own session", async () => {
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((req, body, res) => {
      if (req.url === "/v1/auth/guest")
        return json(res, 200, { user_id: "g", session_token: "ses_g", expires_at: future() });
      expect(req.headers.authorization).toBe("Bearer ses_g");
      if (req.url === "/v1/worlds") {
        expect(JSON.parse(body)).toEqual({ name: "Dot Game", start: "empty" });
        return json(res, 201, { world: { guid: "w-1", name: "Dot Game" } });
      }
      if (req.url === "/v1/worlds/w-1/share")
        return json(res, 200, {
          play_url: "https://zm/play/w-1",
          claim_url: "https://zm/claim/gcl_x",
          expires_at: future(),
          visibility: "unlisted",
        });
      json(res, 404, {});
    }));
    const { guest } = await guestSession(() => {});
    expect(storedGuest()?.session_token).toBe("ses_g");
    const world = await createGuestWorld(guest, "Dot Game");
    expect(world.guid).toBe("w-1");
    const shared = await shareGuestWorld(guest, world.guid);
    expect(shared.play_url).toBe("https://zm/play/w-1");
    expect(shared.claim_url).toBe("https://zm/claim/gcl_x");
  });

  it("reports a ZeroMind that does not share a guest's world as a refusal", async () => {
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((req, _body, res) => {
      if (req.url === "/v1/auth/guest")
        return json(res, 200, { user_id: "g", session_token: "ses_g", expires_at: future() });
      if (req.url?.endsWith("/share")) return json(res, 404, {});
      json(res, 403, { error: { code: "GUEST_LIMIT", message: "a guest can keep 3 worlds", details: { limit: "worlds" } } });
    }));
    const { guest } = await guestSession(() => {});
    const made = await createGuestWorld(guest, "x").catch((e) => e);
    expect(made).toBeInstanceOf(GuestRefused);
    expect(made.limit).toBe("worlds");
    const shared = await shareGuestWorld(guest, "w").catch((e) => e);
    expect(shared).toBeInstanceOf(GuestRefused);
  });
});

describe("guest: a fresh guest", () => {
  let server: Server | undefined;
  beforeEach(() => {
    process.env.ZEROMIND_CONFIG_DIR = mkdtempSync(join(tmpdir(), "zm-guest-fresh-"));
  });
  afterEach(async () => {
    delete process.env.ZEROMIND_CONFIG_DIR;
    delete process.env.ZEROMIND_ISSUER;
    await new Promise((r) => (server ? server.close(r) : r(undefined)));
  });

  it("mints a new guest when asked, whatever is held", async () => {
    let mints = 0;
    ({ server, url: process.env.ZEROMIND_ISSUER } = await serve((req, _body, res) => {
      if (req.url === "/v1/auth/guest") {
        mints++;
        return json(res, 200, { user_id: `g${mints}`, session_token: `ses_g${mints}`, expires_at: future() });
      }
      json(res, 200, { guest: true });
    }));
    await guestSession(() => {});
    const fresh = await guestSession(() => {}, true);
    expect(fresh.minted).toBe(true);
    expect(storedGuest()?.session_token).toBe("ses_g2");
  });
});
