import type { Stats } from "node:fs";
import { type FileHandle, open, statfs } from "node:fs/promises";

import { available, LARGE_READ_BYTES, lend, type Source } from "../io/source.ts";
import { RefusalError } from "../vocabulary.ts";

export async function fileSource(path: string): Promise<Source & { close(): Promise<void> }> {
  // On a mount each is a round trip, so statfs goes out while the open is awaited.
  const checking = isLocalDisk(path);
  let handle: FileHandle;
  try {
    handle = await open(path, "r");
  } catch (cause) {
    const errno =
      typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "";
    throw new RefusalError(PATH_IS_WRONG.has(errno) ? "invalid-target" : "source-failed", {
      cause,
    });
  }
  const fileSize = await sizeOfFile(handle, path);
  const local = await checking;
  const size = () => Promise.resolve(fileSize);
  const read = async (at: number, length: number, into?: Uint8Array) => {
    const bounded = available(at, length, fileSize);
    const unzeroed = bounded >= LARGE_READ_BYTES;
    const lent = unzeroed ? lend(into, bounded) : null;
    const buffer = lent ?? (unzeroed ? Buffer.allocUnsafeSlow(bounded) : new Uint8Array(bounded));
    let filled = 0;
    while (filled < bounded) {
      const { bytesRead } = await handle.read(buffer, filled, bounded - filled, at + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, filled);
  };
  const close = () => handle.close();
  const trip = local ? "local" : "mount";
  return { size, read, close, trip };
}

const NETWORK_MAGIC: Readonly<Record<string, number>> = {
  NFS: 0x6969,
  CIFS: 0xff534d42,
  SMB2: 0xfe534d42,
  SMB: 0x517b,
  "9P": 0x01021997,
  Ceph: 0x00c36400,
  OCFS2: 0x7461636f,
  AFS: 0x5346414f,
  kAFS: 0x6b414653,
};

/**
 * Failures to open that only fixing the path cures.
 * Any other, such as EMFILE, ENOTCONN, ESTALE or EIO, calls for a retry or a look at the transport.
 */
const PATH_IS_WRONG: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EISDIR",
  "ENAMETOOLONG",
  "ELOOP",
  "EACCES",
  "EPERM",
]);

/** A directory or device can open but is not a file, so the call is what needs fixing. */
async function sizeOfFile(handle: FileHandle, path: string): Promise<number> {
  let stats: Stats;
  try {
    stats = await handle.stat();
  } catch (cause) {
    await handle.close();
    throw new RefusalError("source-failed", { cause });
  }
  if (stats.isFile()) return stats.size;
  await handle.close();
  throw new RefusalError("invalid-target", { cause: new Error(`${path} is not a file`) });
}

/** A check whose only purpose is the per-trip tuning. */
async function isLocalDisk(path: string): Promise<boolean> {
  try {
    return !Object.values(NETWORK_MAGIC).includes((await statfs(path)).type);
  } catch {
    return true;
  }
}
