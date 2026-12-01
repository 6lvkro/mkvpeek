import type { Watch } from "../io/abort.ts";
import { inOrder } from "../io/lanes.ts";
import type { WalkFetch } from "../io/source.ts";
import type { BlockFrame } from "../matroska/block.ts";
import { type ClusterWalk, clusterJobs, type WalkFrom } from "../matroska/walked.ts";
import { RefusalError } from "../vocabulary.ts";
import type { ClaimsByNumber, TrackClaim } from "./claim.ts";
import type { Frame } from "./contract.ts";
import type { FrameFile } from "./file.ts";
import { frameOn } from "./timeline.ts";

export async function* framesByWalk(
  file: FrameFile,
  claims: ClaimsByNumber,
  knobs: WalkFetch,
  watch: Watch,
  from?: WalkFrom,
): AsyncGenerator<Frame[]> {
  const { value: timeline } = await file.timeline(watch.signal);
  const fileSize = file.head.fileSize;
  let doneBytes = from?.clusterPos ?? 0;
  watch.onProgress(doneBytes, fileSize);
  const walked = (answer: ClusterWalk) => {
    if (typeof answer === "string") return;
    doneBytes += answer.end - answer.at;
    watch.onProgress(doneBytes, fileSize);
  };
  const jobs = (signal: AbortSignal) => clusterJobs(file, claims, knobs, signal, from);
  const onTimeline = (frame: BlockFrame) => {
    const claim = claims.get(frame.trackNumber) as TrackClaim;
    return frameOn(frame, claim.track.index, timeline);
  };
  // The hop takes up one of the reads, so there is one lane fewer.
  // With no lanes left, the hop walks the clusters itself.
  const lanes = knobs.concurrency - 1;
  const ahead = Math.max(1, lanes) * CLUSTERS_AHEAD_PER_LANE;
  const refused = (answer: ClusterWalk) => typeof answer === "string";
  for await (const answer of inOrder(jobs, lanes, ahead, watch.signal, refused, walked)) {
    if (typeof answer === "string") throw new RefusalError(answer);
    if (answer.frames.length > 0) yield answer.frames.map(onTimeline);
  }
  watch.onProgress(fileSize, fileSize);
}

const CLUSTERS_AHEAD_PER_LANE = 4;
