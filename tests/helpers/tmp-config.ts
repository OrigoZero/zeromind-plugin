import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviseCache, type SessionCache } from "../../src/config.js";

export const withTmpConfigDir = (): { dir: string; cleanup: () => void } => {
  const dir = mkdtempSync(join(tmpdir(), "zeromind-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

/** Put `patch` over what `session.json` holds, as another program on this computer would. */
export const updateCache = async (patch: Partial<SessionCache>): Promise<SessionCache> =>
  (await reviseCache((current) => ({ ...current, ...patch })))!;
