import { available, type Source, type Trip } from "./source.ts";

export interface BlobOptions {
  /** @defaultValue "local" */
  trip?: Trip;
}

/**
 * Reads a `Blob`, such as a picked `File`, as if it were a file on a local disk.
 * For a file on a network share, pass `trip: "mount"`, or the walk reads almost all of it over the network.
 */
export function blobSource(blob: Blob, options: BlobOptions = {}): Source {
  const read: Source["read"] = async (at, length) => {
    const bounded = available(at, length, blob.size);
    const buffer = await blob.slice(at, at + bounded).arrayBuffer();
    return new Uint8Array(buffer);
  };
  return { size: () => Promise.resolve(blob.size), read, trip: options.trip ?? "local" };
}
