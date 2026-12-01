import type { Abortable } from "../vocabulary.ts";

/** Times are unrounded milliseconds on the file's timeline. */
export interface Frame {
  /** The track's `index`, not its TrackNumber. */
  trackIndex: number;
  startMs: number;
  /** null when the block states no duration. */
  durationMs: number | null;
  /** The stored bytes with the track's ContentEncodings undone. Each frame has a buffer of its own. */
  data: Uint8Array;
  /**
   * The bytes the block adds under BlockAddID 1.
   * WebVTT cues written by mkvmerge keep their settings, identifier and comments here.
   */
  additional?: Uint8Array;
}

export interface FrameOptions extends FrameTuning, Abortable {
  /**
   * An unknown path throws a TypeError.
   *
   * @defaultValue "both"
   */
  via?: FrameVia;
  /**
   * Uses the index only for tracks that state their frame count,
   * and times every frame from its cluster's timestamp instead of its cue's.
   * A track that cannot be proven complete falls back to the walk under `both` and is refused under `index`.
   * Passing anything but a boolean throws a TypeError.
   *
   * @defaultValue false
   */
  strict?: boolean;
  /**
   * @example
   * await using container = await openContainer(path);
   * const subtitles = container.tracks.filter((track) => track.type === "subtitle");
   * const reading = container.frames(subtitles, {
   *   onProgress: ({ doneBytes, totalBytes, finder }) => bar.set(finder, doneBytes / totalBytes),
   * });
   * for await (const frame of reading) console.log(frame.startMs);
   *
   * @example
   * // A budget that aborts once a path goes over its cap
   * const stop = new AbortController();
   * const most = { index: 100 * 1024 ** 2, walk: 1024 ** 3 };
   * await using container = await openContainer(path);
   * const subtitles = container.tracks.filter((track) => track.type === "subtitle");
   * const reading = container.frames(subtitles, {
   *   signal: stop.signal,
   *   onProgress: (p) => { if (p.totalBytes > most[p.finder]) stop.abort(); },
   * });
   */
  onProgress?: (progress: FrameProgress) => void;
}

export interface FrameTuning {
  /**
   * An unknown preset throws a TypeError.
   *
   * @defaultValue "balanced"
   */
  preset?: FramePreset;
  /**
   * Must be an integer of at least 1, or the call throws a RangeError. Values above 64 are treated as 64.
   *
   * On a network path this is the number of connections open at once,
   * so **keep it within the target server's socket limit.**
   *
   * @defaultValue 16 on the index path, and on the walk the value the preset sets for the source's trip
   */
  concurrency?: number;
}

/**
 * - `index`: follows the Cues and reads only the frames.
 * It is fast, but it cannot read a file whose muxer wrote no index.
 * It can refuse after it has handed over frames.
 * - `walk`: reads every cluster in order. It is slow, but it needs no index.
 * - `both`: reads with `index` first and falls back to `walk`.
 */
export type FrameVia = "both" | FrameFinder;

/**
 * - `balanced`: aims for the point where transferring more would not cut the time significantly.
 * - `leanest`: transfers as little as possible.
 */
export type FramePreset = "balanced" | "fastest" | "leanest";

/** Reported once with the total before any frame bytes are fetched, then as the read progresses. */
export interface FrameProgress {
  /** Under {@linkcode FrameVia} `both`, `walk` means `index` refused and the read fell back. */
  finder: FrameFinder;
  doneBytes: number;
  /**
   * - `index`: the planned bytes, plus any fetched outside the plan
   * - `walk`: the file size
   */
  totalBytes: number;
}

export type FrameFinder = "index" | "walk";

/** When `lent`, the bytes are borrowed from a window, so copy anything that must outlive the batch. */
export interface FrameBatch {
  frames: Frame[];
  lent: boolean;
}

export interface IndexFetch {
  /** Two ranges at most this far apart are fetched as one, gap included. */
  readonly gapBytes: number;
  readonly concurrency: number;
}
