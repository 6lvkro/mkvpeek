import type { BlockFrame } from "../matroska/block.ts";
import { msOfTicks, type OpenedTrack } from "../matroska/header.ts";
import { type ContainerInfo, RefusalError, type TrackType } from "../vocabulary.ts";
import type { Frame } from "./contract.ts";

export interface Timeline {
  nsPerTick: number;
  zeroTicks: number;
}

export function frameOn(frame: BlockFrame, trackIndex: number, timeline: Timeline): Frame {
  const out: Frame = {
    trackIndex,
    startMs: msOfTicks(frame.startTicks - timeline.zeroTicks, timeline.nsPerTick),
    durationMs:
      frame.durationTicks === null ? null : msOfTicks(frame.durationTicks, timeline.nsPerTick),
    data: frame.payload,
  };
  if (frame.additional !== null) {
    out.additional = frame.additional;
  }
  return out;
}

export async function timelineOf(
  openedTracks: readonly OpenedTrack[],
  info: ContainerInfo,
  firstClusterTicks: () => Promise<number | null>,
): Promise<Timeline> {
  const media = openedTracks.some(({ track }) => TIMELINE_TYPES.has(track.type));
  const firstTicks = media ? await firstClusterTicks() : 0;
  if (firstTicks === null) throw new RefusalError("malformed");
  const nsPerTick = info.timestampScale;
  const delayNs = openedTracks.reduce((most, { track }) => Math.max(most, track.codecDelayNs), 0);
  return { nsPerTick, zeroTicks: firstTicks - Math.round(delayNs / nsPerTick) };
}

const TIMELINE_TYPES: ReadonlySet<TrackType> = new Set(["video", "audio", "complex"]);
