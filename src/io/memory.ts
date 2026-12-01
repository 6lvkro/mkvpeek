import { available, type Source } from "./source.ts";

export function memorySource(bytes: ArrayBufferView | ArrayBuffer): Source {
  const held = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  // The reader never modifies the bytes it reads and only hands out copies, so this does not copy.
  const read: Source["read"] = async (at, length) => {
    const bounded = available(at, length, held.byteLength);
    return held.subarray(at, at + bounded);
  };
  return { size: () => Promise.resolve(held.byteLength), read, trip: "local" };
}
