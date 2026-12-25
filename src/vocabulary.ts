export interface Track {
  readonly type: TrackType;
  /**
   * The position in the track list, in TrackEntry order.
   *
   * In a file with only video, audio and subtitle tracks, it matches ffmpeg's `0:N`.
   */
  readonly index: number;
  /** The container's TrackNumber. */
  readonly number: number;
  /** The TrackUID in hexadecimal. */
  readonly uid: string | null;
  readonly codecId: string;
  /**
   * Decompressed if the track stores it compressed.
   * It is null if the track states none, or if this reader cannot decompress it.
   */
  readonly codecPrivate: Uint8Array | null;
  /**
   * Exactly as the container states it, or the spec default `eng` if it states none.
   * When {@linkcode languageIetf} is present, the spec says to follow that instead.
   */
  readonly language: string;
  /** Passed through as stated. */
  readonly languageIetf: string | null;
  readonly name: string | null;
  readonly flags: TrackFlags;
  /** Frame times already account for the largest CodecDelay that any track states. */
  readonly codecDelayNs: number;
  /**
   * The SimpleTags of each Tag whose last TagTrackUID in Targets points to this track.
   * ffprobe attaches them to the same track.
   */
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

/** `enabled`, `default` and `forced` have the spec defaults (1, 1, 0) applied. */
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
  /** null if the container states none. */
  readonly durationMs: number | null;
  /** Nanoseconds per tick, or 1,000,000 if the container states none. */
  readonly timestampScale: number;
}

/** The file's bytes are not read. */
export interface Attachment {
  readonly fileName: string | null;
  readonly mimeType: string | null;
  readonly description: string | null;
  /** Where the file's bytes start in the container, or null if the attachment has no bytes. */
  readonly at: number | null;
  readonly size: number;
  /** The FileUID in hexadecimal. */
  readonly uid: string | null;
}

export interface TrackTag {
  readonly name: string;
  readonly value: string;
}

/** A `Uint8Array` over an `ArrayBuffer` of its own. */
export type Bytes = ReturnType<Uint8Array["slice"]>;

/**
 * - `not-matroska`: there is no EBML header.
 * - `malformed`: the container breaks the spec.
 * - `unreadable`: no spec violation was found, but this reader cannot read the file.
 * - `source-failed`: the bytes did not arrive. Retry, or check the transport.
 * - `invalid-target`: the input itself cannot be opened. Fix the call.
 * - `cancelled`: the caller aborted through its signal, or the container was closed.
 *
 * The list may grow, so a branch on the code should handle unknown codes.
 */
export type RefusalCode =
  "not-matroska" | "malformed" | "unreadable" | "source-failed" | "invalid-target" | "cancelled";

export interface Abortable {
  /**
   * Stops only this call, before its next read, frame or progress report, and ends it as `cancelled`.
   *
   * @example
   * const stop = new AbortController();
   * const patience = setTimeout(() => stop.abort(), 5_000);
   * await peekTracks(url, { signal: stop.signal }).finally(() => clearTimeout(patience));
   */
  signal?: AbortSignal | null;
}

/**
 * Thrown when a peek, an open, a frame read or `attachments` refuses.
 *
 * For `source-failed`, `cause` is the error the source threw, or what was wrong with its response.
 * For `invalid-target` on a path that did not open, `cause` is the error the open threw.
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
 * Whether a refused file is worth handing to another tool such as ffmpeg.
 * Takes a {@linkcode RefusalError} or its {@linkcode RefusalError.code|code}.
 * True when the container was read and refused, and false otherwise.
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
