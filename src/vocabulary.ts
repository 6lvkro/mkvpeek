export interface Track {
  readonly type: TrackType;
  /**
   * The position in the track list.
   *
   * The same count as ffmpeg's `0:N`.
   */
  readonly index: number;
  /** The container's TrackNumber. */
  readonly number: number;
  /** The TrackUID in hexadecimal, null where it is unstated. */
  readonly uid: string | null;
  /** The Matroska CodecID, such as `S_TEXT/ASS`. */
  readonly codecId: string;
  /** As the track stored it, null where it states none. */
  readonly codecPrivate: Uint8Array | null;
  /**
   * Exactly what the container states, or the spec default `eng` where it states none.
   * Where {@linkcode languageIetf} is present, the spec says to follow it instead.
   */
  readonly language: string;
  /** Passed through as stated. */
  readonly languageIetf: string | null;
  readonly name: string | null;
  readonly flags: TrackFlags;
  /** Frame times already account for the largest CodecDelay any track states. */
  readonly codecDelayNs: number;
  /** The SimpleTags of every Tag whose last TagTrackUID in Targets is this track's, where ffprobe attaches them too. */
  readonly tags: TrackTag[];
}

export type TrackType =
  | "video"
  | "audio"
  | "complex"
  | "logo"
  | "subtitle"
  | "buttons"
  | "control"
  | "metadata"
  | "unknown";

/**
 * `enabled`, `default` and `forced` are effective values with the spec defaults (1, 1, 0) applied;
 * the other five have no default.
 */
export interface TrackFlags {
  readonly enabled: boolean;
  readonly default: boolean;
  readonly forced: boolean;
  readonly hearingImpaired: boolean | null;
  readonly visualImpaired: boolean | null;
  readonly textDescriptions: boolean | null;
  readonly original: boolean | null;
  readonly commentary: boolean | null;
}

export interface ContainerInfo {
  readonly title: string | null;
  readonly muxingApp: string | null;
  readonly writingApp: string | null;
  /** null where the container states none. */
  readonly durationMs: number | null;
  /** Nanoseconds per tick, 1,000,000 where the container states none. */
  readonly timestampScale: number;
}

/** What an attached file states of itself, its bytes left unread. */
export interface Attachment {
  readonly fileName: string | null;
  readonly mimeType: string | null;
  readonly description: string | null;
  /** Where the file's bytes start in the container, for a read of `size` bytes; null where it holds none. */
  readonly at: number | null;
  readonly size: number;
  /** The FileUID in hexadecimal, as `Track.uid` is spelt. */
  readonly uid: string | null;
}

export interface TrackTag {
  readonly name: string;
  readonly value: string;
}

/** A `Uint8Array` over an `ArrayBuffer` of its own. */
export type Bytes = ReturnType<Uint8Array["slice"]>;

/**
 * The reasons a requested read could not be completed.
 *
 * - `not-matroska`: there is no EBML header.
 *
 * - `malformed`: the container does not conform.
 *
 * - `unreadable`: no break of the spec was found, but this reader's path could not do it.
 *
 * - `source-failed`: the bytes did not arrive; retry, or check the transport.
 *
 * - `invalid-target`: the input itself cannot be opened; fix the call.
 *
 * - `cancelled`: the caller's signal fired, or the container was closed.
 *
 * The list can grow, so a branch on codes should leave room for one that does not exist yet.
 */
export type RefusalCode =
  | "not-matroska"
  | "malformed"
  | "unreadable"
  | "source-failed"
  | "invalid-target"
  | "cancelled";

export interface Abortable {
  /**
   * Stops this call alone before its next read, frame or progress report, and it then ends `cancelled`.
   *
   * @example
   * const stop = new AbortController();
   * const patience = setTimeout(() => stop.abort(), 5_000);
   * await peekTracks(url, { signal: stop.signal }).finally(() => clearTimeout(patience));
   */
  signal?: AbortSignal | null;
}

/**
 * Thrown as a refusal by a peek, an open, a frame read or `attachments`.
 *
 * Under `source-failed`, its `cause` is what the source threw or why the source's answer was wrong;
 * under `invalid-target` for a path that did not open, it is what the open threw.
 */
export class RefusalError extends Error {
  readonly code: RefusalCode;

  constructor(code: RefusalCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = "RefusalError";
    this.code = code;
  }
}

/**
 * Whether the file behind a `RefusalError`, or its `code`, is worth handing to another tool, ffmpeg say.
 *
 * Yes for a refusal that read the container;
 * no for one where the bytes did not arrive or the call was wrong, and for anything else.
 *
 * @example
 * try {
 *   return (await peekTracks(path)).tracks;
 * } catch (error) {
 *   if (worthFallback(error)) return demux(path);
 *   throw error;
 * }
 */
export function worthFallback(refusal: unknown): boolean {
  if (refusal instanceof RefusalError) return worthFallback(refusal.code);
  return Object.entries(WORTH_FALLBACK).some(([code, worth]) => worth && code === refusal);
}

const WORTH_FALLBACK: Readonly<Record<RefusalCode, boolean>> = {
  "not-matroska": true,
  malformed: true,
  unreadable: true,
  "source-failed": false,
  "invalid-target": false,
  cancelled: false,
};
