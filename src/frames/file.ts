import type { CueIndex } from "../matroska/cues.ts";
import type { OpenedSegment } from "../matroska/header.ts";
import type { Timeline } from "./timeline.ts";

export interface FrameFile extends OpenedSegment {
  timeline(signal: AbortSignal): Promise<Bought<Timeline>>;
  cues(signal: AbortSignal): Promise<Bought<CueIndex>>;
}

/**
 * `bytes` is how many bytes were received while fetching the value.
 * Only the first caller gets that count, and later callers get 0.
 */
export interface Bought<T> {
  value: T;
  bytes: number;
}
