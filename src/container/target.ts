import { blobSource } from "../io/blob.ts";
import { urlSource } from "../io/http.ts";
import { memorySource } from "../io/memory.ts";
import { available, type Source, TRIPS, type Trip } from "../io/source.ts";
import { RefusalError } from "../vocabulary.ts";

/** A string is a path (Node) or a URL. A `Blob` is read with {@linkcode blobSource}'s defaults. */
export type Target = Source | Blob | ArrayBufferView | ArrayBuffer | string;

export type Opener = (target: string) => Promise<OpenedSource>;

export interface TargetLease {
  source: LeasedSource;
  release?(): Promise<void>;
}

export interface OpenedSource extends Source {
  close?(): Promise<void>;
}

type LeasedSource = Source & { readonly trip: Trip };

export const viaUrl: Opener = (target) => urlSource(target);

export async function leaseOf(target: Target, open: Opener): Promise<TargetLease> {
  if (typeof target !== "string") return { source: guarded(heldSource(target)) };
  const source = await open(target);
  const release = async () => {
    await source.close?.().catch(() => {});
  };
  return { source: guarded(source), release };
}

function guarded(source: Source): LeasedSource {
  // The reader asks for the size before it reads, so reads before that skip the length check.
  let fileSize = 0;
  const size: Source["size"] = async (signal) => {
    const answer: unknown = await fromSource(() => source.size(signal));
    if (!Number.isSafeInteger(answer) || (answer as number) < 0) {
      throw sourceFailed("answered a size that is no count of bytes");
    }
    fileSize = answer as number;
    return fileSize;
  };
  const held = (answer: unknown, at: number, length: number) => {
    if (!ArrayBuffer.isView(answer) || (answer as Uint8Array).BYTES_PER_ELEMENT !== 1) {
      throw sourceFailed("answered a read with something other than bytes");
    }
    if (answer.byteLength < available(at, length, fileSize)) {
      throw sourceFailed("answered a read short of the bytes its size holds there");
    }
    // Windows take copies with slice, but a Buffer's slice returns a view,
    // so the answer is rewrapped as a plain Uint8Array.
    const view = new Uint8Array(answer.buffer, answer.byteOffset, answer.byteLength);
    const { buffer } = answer;
    const resizable = "resizable" in buffer && buffer.resizable === true;
    return buffer instanceof ArrayBuffer && !resizable ? view : view.slice();
  };
  const read: Source["read"] = async (at, length, into, signal) => {
    const answer: unknown = await fromSource(() => source.read(at, length, into, signal));
    return held(answer, at, length);
  };
  const readRanges: Source["readRanges"] = async (ranges, signal) => {
    const answer: unknown = await fromSource(() => source.readRanges?.(ranges, signal) ?? null);
    if (answer === null) return null;
    if (!Array.isArray(answer) || answer.length !== ranges.length) {
      throw sourceFailed("answered a read of ranges with other than one view for each");
    }
    return ranges.map(({ at, length }, k) => held(answer[k], at, length));
  };
  const { trip: given } = source;
  const trip = given !== undefined && Object.hasOwn(TRIPS, given) ? given : "remote";
  return { size, read, ...(source.readRanges === undefined ? {} : { readRanges }), trip };
}

async function fromSource<T>(ask: () => T | Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (cause) {
    throw new RefusalError("source-failed", { cause });
  }
}

function sourceFailed(why: string): RefusalError {
  const cause = new Error(why);
  return new RefusalError("source-failed", { cause });
}

function heldSource(target: Exclude<Target, string>): Source {
  if (target instanceof ArrayBuffer || ArrayBuffer.isView(target)) {
    try {
      return memorySource(target);
    } catch {
      throw new RefusalError("invalid-target");
    }
  }
  if (target instanceof Blob) return blobSource(target);
  const readsAndSizes =
    target !== null &&
    target !== undefined &&
    typeof target.read === "function" &&
    typeof target.size === "function";
  if (readsAndSizes) return target;
  throw new RefusalError("invalid-target");
}
