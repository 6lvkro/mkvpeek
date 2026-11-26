import type { CueIndex } from "../matroska/cues.js";
import type { OpenedSegment } from "../matroska/header.js";
import type { Timeline } from "./timeline.js";

/** Its timeline and cues are bought when first asked, and kept. */
export interface FrameFile extends OpenedSegment {
  timeline(signal: AbortSignal): Promise<Bought<Timeline>>;
  cues(signal: AbortSignal): Promise<Bought<CueIndex>>;
}

/**
 * `bytes` is what the source sent to buy it,
 * and only the first asking read's answer carries it; later answers carry 0.
 */
export interface Bought<T> {
  value: T;
  bytes: number;
}
