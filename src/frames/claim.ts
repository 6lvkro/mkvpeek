import type { Undo } from "../matroska/encoding.ts";
import type { OpenedTrack } from "../matroska/header.ts";
import type { Track, TrackType } from "../vocabulary.ts";

export type ClaimsByNumber = ReadonlyMap<number, TrackClaim>;

export interface TrackClaim {
  track: Track;
  statedFrames: number | null;
  undo: Undo | null;
}

export function claimFor({ track, undo }: OpenedTrack): TrackClaim | null {
  if (!READABLE_TYPES.has(track.type) || undo === false) return null;
  const statedFrames = statedFrameCount(track);
  return { track, statedFrames, undo };
}

/** Whether `count` cues can be taken to point to every frame of the track. */
export function vouchable({ statedFrames }: TrackClaim, count: number, strict: boolean): boolean {
  if (count === 0 || strict) return statedFrames === count;
  return statedFrames === null || statedFrames === count;
}

/** Only subtitles are read, since subtitle blocks are unlaced and every subtitle frame has a cue point. */
const READABLE_TYPES: ReadonlySet<TrackType> = new Set(["subtitle"]);

function statedFrameCount({ tags }: Track): number | null {
  const stated = tags.find((tag) => tag.name === "NUMBER_OF_FRAMES");
  if (stated === undefined) return null;
  const count = stated.value.trim() === "" ? Number.NaN : Number(stated.value);
  return Number.isInteger(count) ? count : null;
}
