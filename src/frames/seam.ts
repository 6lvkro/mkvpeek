import type { Track } from "../vocabulary.ts";
import type { FrameBatch, FrameOptions } from "./contract.ts";

export type BatchRead = (tracks: readonly Track[], options: FrameOptions) => BatchReading;

/**
 * Writers hand over pieces within a batch as well,
 * so they check for a stop with `cancelIfStopped` at every piece.
 */
interface BatchReading {
  batches: AsyncIterable<FrameBatch>;
  cancelIfStopped: () => void;
}

/**
 * The channel through which a writer takes a container's frames a batch at a time.
 * It saves the async handoff and the copy that each frame would otherwise cost.
 */
export const BATCH_READS = new WeakMap<object, BatchRead>();
