/** Anything that can read bytes by offset and length can be a source. */
export interface Source {
  /** @param signal Needed only by a source that must fetch to learn the size. */
  size(signal?: AbortSignal): Promise<number>;
  /**
   * Returns `length` bytes from `at`.
   * Returning fewer anywhere but at the end of the file means the source has stalled.
   *
   * @param into A buffer the source may fill and return a subarray of. The source may ignore it.
   * Once the read settles, the source must leave it alone.
   *
   * @param signal Needed only by a source that can cancel a read in progress.
   */
  read(at: number, length: number, into?: Uint8Array, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Reads several ranges at once and returns the bytes {@linkcode read} would return for each, in order.
   * Returns null if they cannot be read at once, and the reader then calls {@linkcode read} for each range.
   */
  readRanges?(ranges: readonly ByteRange[], signal?: AbortSignal): Promise<Uint8Array[] | null>;
  /** @defaultValue "remote" */
  trip?: Trip;
}

/**
 * Where reads from this source travel.
 *
 * - `local`: a disk on this machine.
 * - `mount`: a network share read as files, such as SMB or NFS.
 * - `remote`: a server across a network, such as an HTTP server.
 */
export type Trip = "local" | "mount" | "remote";

export interface ByteRange {
  at: number;
  length: number;
}

export interface SizedSource {
  source: Source;
  fileSize: number;
}

export interface WalkFetch {
  /** How many bytes the walk reads at once when it runs short. */
  readonly blockAheadBytes: number;
  readonly concurrency: number;
}

/**
 * Inflates zlib-deflated bytes into a new buffer.
 * A stream that inflates past `most` bytes is stopped there and rejected.
 */
export type Inflate = (deflated: Uint8Array, most: number) => Promise<Uint8Array>;

export const TRIPS: Readonly<Record<Trip, true>> = { local: true, mount: true, remote: true };

/** Wide enough to fetch a typical header in one round trip. */
export const HEAD_BYTES = 128 * 1024;

/** On a large read, zero-filling takes as long as the read, so from this size a file Source skips it. */
export const LARGE_READ_BYTES = 16 * 1024;

export const lend = (into: Uint8Array | undefined, bounded: number): Uint8Array | null =>
  into !== undefined && into.length >= bounded ? into.subarray(0, bounded) : null;

export function available(at: number, length: number, size: number): number {
  const addressable = Number.isInteger(at) && at >= 0 && Number.isInteger(length) && length >= 0;
  if (!addressable) {
    throw new RangeError(`a read asked for ${String(length)} bytes at ${String(at)}`);
  }
  return Math.max(0, Math.min(length, size - at));
}
