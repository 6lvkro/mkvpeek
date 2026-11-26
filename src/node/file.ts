import { type FileHandle, open, statfs } from "node:fs/promises";

import { available, LARGE_READ_BYTES, lend, type Source } from "../io/source.js";
import { RefusalError } from "../vocabulary.js";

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
  const local = await checking;
  let fileSize: number | null = null;
  const size = async (): Promise<number> => {
    fileSize ??= (await handle.stat()).size;
    return fileSize;
  };
  const read = async (at: number, length: number, into?: Uint8Array) => {
    const bounded = available(at, length, await size());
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

const NETWORK_MAGIC: ReadonlySet<number> = new Set([
  0x6969, // NFS
  0xff534d42, // CIFS
  0xfe534d42, // SMB2
  0x517b, // SMB
  0x01021997, // 9P
  0x00c36400, // Ceph
  0x7461636f, // OCFS2
  0x5346414f, // AFS
  0x6b414653, // kAFS
]);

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

/** A check whose only purpose is the per-trip tuning. */
async function isLocalDisk(path: string): Promise<boolean> {
  try {
    return !NETWORK_MAGIC.has((await statfs(path)).type);
  } catch {
    return true;
  }
}
