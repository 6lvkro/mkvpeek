import type { Track } from "../vocabulary.js";
import type { FrameBatch, FrameOptions } from "./contract.js";

export type BatchRead = (tracks: readonly Track[], options: FrameOptions) => BatchReading;

/**
 * Writers hand over pieces within a batch too,
 * so they check for a stop with `cancelIfStopped` at each piece;
 * the read checks only between batches.
 */
interface BatchReading {
  batches: AsyncIterable<FrameBatch>;
  cancelIfStopped: () => void;
}

/**
 * The way a writer takes a container's frames a batch at a time,
 * sparing the async handoff and the copy of each frame.
 */
export const BATCH_READS = new WeakMap<object, BatchRead>();
