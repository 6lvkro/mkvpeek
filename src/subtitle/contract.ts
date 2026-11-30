import type { Bytes, Track } from "../vocabulary.ts";

/** The next bytes of a track's file. */
export type SubtitlePiece = SubtitleFile;

export interface SubtitleFile<T = Bytes> {
  track: Track;
  format: SubtitleFormat;
  /** In the text formats, the body is exactly the bytes the track stores. */
  bytes: T;
}

/** A subtitle file's format, by its extension. */
export type SubtitleFormat = "ass" | "ssa" | "srt" | "vtt" | "sup";
