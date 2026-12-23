// One file into an engine's VFS, of any size, as one call to the caller.
//
// A `write_file` call carries the whole file base64 in one call, and through
// ZeroMind's `/mcp` that call is one bridge frame and one engine call, given
// 45 s. A file past one window goes instead as `vfs_put` windows under one
// upload id, read from disk a window at a time: each window is a small call
// of its own, and the window that completes the file answers what
// `write_file` answers. A window whose answer is lost is sent again, and the
// engine answers how far the upload has got, so the upload goes on from there.

import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";

/** Raw bytes one window carries: 4 MiB, under 6 MB of base64. */
export const WINDOW_BYTES = 4 * 1024 * 1024;

/** How many times one window is sent before the upload gives up. */
export const WINDOW_ATTEMPTS = 4;

/** What a tool answered, as the clients this CLI drives answer it. */
export type WindowedOutcome = { text: string; isError: boolean; structuredContent?: unknown };

/** The part of a client a windowed write uses. */
export type WindowCaller = {
  callTool: (name: string, args: Record<string, unknown>) => Promise<WindowedOutcome>;
};

/** Where a file's bytes come from: a file on disk, or bytes already held. */
export type WriteSource = { file: string } | { bytes: Buffer };

/** The terms of one write: `write_file`'s own arguments beside the bytes. */
export type WriteTerms = {
  path: string;
  quiet?: boolean;
  durable?: boolean;
  awaitImport?: boolean;
  /** Which client the write lands on; a windowed write names `agent` when none is given, where `write_file` lands. */
  client?: string;
};

/** How a windowed write told its caller what happened, beside the answer. */
export type WindowedWrite = {
  outcome: WindowedOutcome;
  bytes: number;
  /** The windows sent, retries included; 1 for a file sent as one `write_file`. */
  calls: number;
};

const sizeOf = async (source: WriteSource): Promise<number> =>
  "bytes" in source ? source.bytes.length : (await fs.stat(source.file)).size;

/** The bytes of `source` from `offset`, at most `length` of them. */
const readWindow = async (
  source: WriteSource,
  handle: fs.FileHandle | undefined,
  offset: number,
  length: number,
): Promise<Buffer> => {
  if ("bytes" in source) return source.bytes.subarray(offset, offset + length);
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle!.read(buffer, read, length - read, offset + read);
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  if (read !== length) {
    throw new Error(`'${(source as { file: string }).file}' ended at byte ${offset + read} while it was being sent; it changed during the upload`);
  }
  return buffer;
};

/** The fields of a tool answer, read from its structured content or its text. */
const answerFields = (outcome: WindowedOutcome): Record<string, unknown> | undefined => {
  if (outcome.structuredContent && typeof outcome.structuredContent === "object")
    return outcome.structuredContent as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(outcome.text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** Whether a refusal says the server forwards no `vfs_put`. */
const unknownTool = (outcome: WindowedOutcome): boolean => /unknown tool:\s*vfs_put/.test(outcome.text);

/** Whether a refusal says the engine holds nothing of this upload to go on with. */
const uploadLost = (outcome: WindowedOutcome): boolean =>
  /holds nothing to continue|holds \d+ bytes of .*, and this window starts at byte/.test(outcome.text);

/**
 * Write `source` to `terms.path`: as one `write_file` when it fits one
 * window, else as `vfs_put` windows read from disk one at a time. Answers the
 * answer `write_file` would have given, a refusal included. `note` hears
 * anything the caller should be told beside it.
 */
export async function writeInWindows(
  client: WindowCaller,
  source: WriteSource,
  terms: WriteTerms,
  note: (line: string) => void = () => {},
  window = WINDOW_BYTES,
): Promise<WindowedWrite> {
  const size = await sizeOf(source);
  const handle = "file" in source ? await fs.open(source.file, "r") : undefined;
  try {
    const writeArgs = (bytes: Buffer): Record<string, unknown> => ({
      path: terms.path,
      content_b64: bytes.toString("base64"),
      ...(terms.quiet !== undefined ? { quiet: terms.quiet } : {}),
      ...(terms.durable !== undefined ? { durable: terms.durable } : {}),
      ...(terms.awaitImport !== undefined ? { awaitImport: terms.awaitImport } : {}),
      ...(terms.client !== undefined ? { client: terms.client } : {}),
    });
    if (size <= window) {
      const outcome = await client.callTool("write_file", writeArgs(await readWindow(source, handle, 0, size)));
      return { outcome, bytes: size, calls: 1 };
    }
    const upload = `upl_${randomBytes(12).toString("hex")}`;
    let offset = 0;
    let calls = 0;
    let restarted = false;
    for (;;) {
      const length = Math.min(window, size - offset);
      const data = (await readWindow(source, handle, offset, length)).toString("base64");
      let outcome: WindowedOutcome | undefined;
      let failure: unknown;
      for (let attempt = 1; attempt <= WINDOW_ATTEMPTS; attempt++) {
        calls++;
        try {
          outcome = await client.callTool("vfs_put", {
            path: terms.path,
            upload,
            offset,
            size,
            data,
            ...(terms.quiet !== undefined ? { quiet: terms.quiet } : {}),
            ...(terms.durable !== undefined ? { durable: terms.durable } : {}),
            ...(terms.awaitImport !== undefined ? { awaitImport: terms.awaitImport } : {}),
            client: terms.client ?? "agent",
          });
          break;
        } catch (error) {
          // The call reached nothing, or its answer was lost: the same window
          // is sent again, and the engine answers how far the upload has got.
          failure = error;
        }
      }
      if (outcome === undefined) {
        throw new Error(
          `'${terms.path}': the window at byte ${offset} of ${size} was sent ${WINDOW_ATTEMPTS} times and answered none of them: ${(failure as Error)?.message ?? failure}`,
        );
      }
      if (outcome.isError && unknownTool(outcome) && offset === 0) {
        note(
          `this ZeroMind forwards no vfs_put, so '${terms.path}' (${size} bytes) goes in one write_file call`,
        );
        const whole = await readWindow(source, handle, 0, size);
        return { outcome: await client.callTool("write_file", writeArgs(whole)), bytes: size, calls: calls + 1 };
      }
      if (outcome.isError && uploadLost(outcome) && !restarted) {
        // The engine let the upload go (it restarted, or it is a version that
        // drops an upload a window is sent twice to): send it again from byte 0.
        note(`the engine held nothing of '${terms.path}' at byte ${offset}; sending it again from the start`);
        restarted = true;
        offset = 0;
        continue;
      }
      if (outcome.isError) return { outcome, bytes: size, calls };
      // The window that completes the file answers what write_file answers.
      if (offset + length >= size) return { outcome, bytes: size, calls };
      const fields = answerFields(outcome);
      const received = typeof fields?.received === "number" ? fields.received : undefined;
      if (received === undefined || received <= offset || received > size) {
        throw new Error(
          `'${terms.path}': the engine answered the window at byte ${offset} of ${size} with ${outcome.text.slice(0, 300)} rather than how far the upload has got`,
        );
      }
      offset = received;
    }
  } finally {
    await handle?.close();
  }
}
