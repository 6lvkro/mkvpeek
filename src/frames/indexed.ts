import { isGrammarError, type Window } from "../ebml.ts";
import { stopIfAborted, type Watch } from "../io/abort.ts";
import { gathered } from "../io/lanes.ts";
import { available, type ByteRange, type SizedSource } from "../io/source.ts";
import { coalesceAcross, fetchSpans, holds, StoneIndex, WindowIndex } from "../io/windows.ts";
import { lentFrame, plainFrame, undoneFrame } from "../matroska/block.ts";
import { CLUSTER_PROBE_BYTES } from "../matroska/chain.ts";
import type { CueIndex, CuePosition } from "../matroska/cues.ts";
import type { OpenedTrack } from "../matroska/header.ts";
import {
  blockShortfall,
  type LocatedBlock,
  locateByClusterHeads,
  locateByCue,
  planBlockRanges,
  planProbes,
  readLocatedFrame,
} from "../matroska/indexed.ts";
import { RefusalError } from "../vocabulary.ts";
import { type ClaimsByNumber, claimFor, type TrackClaim, vouchable } from "./claim.ts";
import type { Frame, IndexFetch } from "./contract.ts";
import type { FrameFile } from "./file.ts";
import { frameOn, type Timeline } from "./timeline.ts";

/** A group's frames, and the cue of the last, which every later frame lies past. */
export interface IndexedGroup {
  frames: Frame[];
  through: CuePosition;
}

/** Hands over a round's frames a group at a time, each group once it is read. */
export async function* framesByIndex(
  file: FrameFile,
  claims: ClaimsByNumber,
  knobs: IndexFetch,
  strict: boolean,
  lend: boolean,
  watch: Watch,
): AsyncGenerator<IndexedGroup> {
  try {
    const parts = [() => file.timeline(watch.signal), () => file.cues(watch.signal)] as const;
    const [timelineBought, cuesBought] = await gathered(parts, knobs.concurrency, watch.signal);
    const { value: timeline } = timelineBought;
    const { value: cues } = cuesBought;
    const plan = planFrames(cues, claims, strict);
    const { head } = file;
    const headBytes = head.bytes.length + timelineBought.bytes + cuesBought.bytes;
    const stones = stonesOf(file, cues, claims);
    const rounds: PlannedRound[] = [];
    for (let start = 0; start < plan.length; start += FRAMES_PER_ROUND) {
      const slice = plan.slice(start, start + FRAMES_PER_ROUND);
      const positions = slice.map((p) => p.cue);
      const blocks = planBlockRanges(positions);
      const toBuy = unheld(blocks, head);
      const spans = coalesceAcross(toBuy, stones, knobs.gapBytes);
      const round = { slice, spans, bytes: bytesOf(spans) };
      rounds.push(round);
    }
    const totalBytes = headBytes + rounds.reduce((sum, r) => sum + r.bytes, 0);
    watch.onProgress(headBytes, totalBytes);
    const invariants = {
      sized: { source: file.source, fileSize: head.fileSize },
      claims,
      timeline,
      knobs,
      strict,
      lend,
      head,
    };
    const progressBytes = { headBytes, totalBytes };
    yield* byRound(invariants, rounds, progressBytes, watch);
  } catch (error) {
    // Grammar the index meets says this path could not read the file, not that the container is broken.
    if (isGrammarError(error)) throw new RefusalError("unreadable");
    throw error;
  }
}

interface PlannedRound {
  slice: PlannedCue[];
  spans: ByteRange[];
  bytes: number;
}

interface PlannedCue {
  claim: TrackClaim;
  cue: CuePosition;
}

interface RoundInvariants {
  sized: SizedSource;
  claims: ClaimsByNumber;
  timeline: Timeline;
  knobs: IndexFetch;
  strict: boolean;
  lend: boolean;
  head: Window;
}

interface ProbedRound extends FetchedGroup {
  located: (LocatedBlock | null)[];
  /** Each cue's block bytes the probes left unbought. */
  tails: (ByteRange | null)[];
}

interface FetchedGroup {
  windows: WindowIndex;
  unplannedBytes: number;
}

/** A run of a round's cues, read and handed over together. */
interface Group {
  from: number;
  to: number;
}

/** The blocks of a slice's cues read by their own time, each at its cue's place in the slice. */
type Timed = (LocatedBlock | undefined)[];

const FRAMES_PER_ROUND = 4096;

/** What a group may buy past its round's probes, as a round of large frames would otherwise hold them all. */
const GROUP_BYTES = 2 * 1024 ** 2;

const NO_STONES = new StoneIndex([]);

/** A range that crosses the head's edge is kept whole, since split there its element would lie in no window. */
const unheld = (ranges: readonly ByteRange[], head: Window): ByteRange[] =>
  ranges.flatMap((range) => {
    const length = available(range.at, range.length, head.fileSize);
    if (length === 0 || holds(head, range.at, length)) return [];
    return [{ at: range.at, length }];
  });

const bytesOf = (spans: readonly ByteRange[]): number =>
  spans.reduce((sum, span) => sum + span.length, 0);

function planFrames(byTrack: CueIndex, claims: ClaimsByNumber, strict: boolean): PlannedCue[] {
  const planned: PlannedCue[] = [];
  for (const claim of claims.values()) {
    const cues = byTrack.get(claim.track.number) ?? [];
    if (!vouchable(claim, cues.length, strict)) {
      throw new RefusalError("unreadable");
    }
    for (const cue of cues) planned.push({ claim, cue });
  }
  planned.sort((a, b) => a.cue.clusterPos - b.cue.clusterPos || a.cue.relPos - b.cue.relPos);
  return planned;
}

/** The blocks the other readable tracks' cues name, which may close the holes between this read's. */
function stonesOf(file: FrameFile, byTrack: CueIndex, claims: ClaimsByNumber): StoneIndex {
  const chosen = new Set(claims.keys());
  const givesStones = (openedTrack: OpenedTrack) =>
    !chosen.has(openedTrack.track.number) && claimFor(openedTrack) !== null;
  const readable = file.openedTracks.filter(givesStones);
  const numbers = new Set(readable.map(({ track }) => track.number));
  const cues = [...byTrack]
    .filter(([number]) => numbers.has(number))
    .flatMap(([, positions]) => positions);
  const blocks = planBlockRanges(cues);
  const stones = unheld(blocks, file.head);
  return new StoneIndex(stones);
}

async function* byRound(
  invariants: RoundInvariants,
  rounds: readonly PlannedRound[],
  { headBytes, totalBytes }: { headBytes: number; totalBytes: number },
  { onProgress, signal }: Watch,
): AsyncGenerator<IndexedGroup> {
  let doneBytes = headBytes;
  let priceBytes = totalBytes;
  let blocksEnd = 0;
  for (const round of rounds) {
    stopIfAborted(signal);
    const probed = await probeRound(invariants, round, signal);
    blocksEnd = disjointEnd(probed.located, blocksEnd);
    doneBytes += probed.unplannedBytes;
    priceBytes += probed.unplannedBytes;
    for (const group of groupsOf(probed.tails, GROUP_BYTES)) {
      const lacking = probed.tails.slice(group.from, group.to).filter((tail) => tail !== null);
      const { windows, unplannedBytes } = await buy(invariants, lacking, probed.windows, signal);
      const slice = round.slice.slice(group.from, group.to);
      const located = probed.located.slice(group.from, group.to);
      const groupFrames = await readGroup(windows, slice, located, invariants);
      doneBytes += unplannedBytes;
      priceBytes += unplannedBytes;
      // The round's planned spans count as done with its last group, so the price is not met while a group remains.
      if (group.to === probed.tails.length) {
        doneBytes += round.bytes;
      }
      onProgress(doneBytes, priceBytes);
      const last = slice.at(-1) as PlannedCue;
      yield { frames: groupFrames, through: last.cue };
    }
  }
}

/** Following a block that starts before the previous one ends buys and copies the same bytes again for each cue. */
function disjointEnd(located: readonly (LocatedBlock | null)[], from: number): number {
  let end = from;
  for (const block of located) {
    if (block === null) continue;
    if (block.blockAt < end) throw new RefusalError("unreadable");
    end = block.outer.next;
  }
  return end;
}

/** A cue not read by its own time has its cluster's head bought. */
async function probeRound(
  invariants: RoundInvariants,
  { slice, spans }: PlannedRound,
  signal: AbortSignal,
): Promise<ProbedRound> {
  const { sized, knobs, strict, head } = invariants;
  const bought = await fetchSpans(sized, spans, knobs.concurrency, signal);
  const blockWindows = new WindowIndex(bought, head);
  const timed = strict ? slice.map(() => undefined) : timedByCue(blockWindows, slice);
  // A timed cue's tail is known from the planned spans alone.
  const tails = timed.map((cued) =>
    cued === undefined ? null : blockShortfall(blockWindows, cued),
  );
  const untimedAt: number[] = [];
  for (let at = 0; at < slice.length; at += 1) {
    if (timed[at] === undefined) untimedAt.push(at);
  }
  const untimed = untimedAt.map((at) => (slice[at] as PlannedCue).cue);
  const clusters = untimed.map((cue) => cue.clusterPos);
  const heads = unheldHeads(blockWindows, clusters);
  const probes = planProbes(heads);
  const leading = leadingTails(timed, tails, GROUP_BYTES);
  const riding = leading.map((at) => tails[at] as ByteRange);
  const toProbe = [...probes, ...riding];
  const { windows, unplannedBytes } = await buy(invariants, toProbe, blockWindows, signal);
  for (const at of leading) {
    tails[at] = null;
  }
  const located = timed.map((cued) => cued ?? null);
  const untimedLocated = locateByClusterHeads(windows, untimed);
  for (let i = 0; i < untimedAt.length; i += 1) {
    const at = untimedAt[i] as number;
    const block = untimedLocated[i] ?? null;
    located[at] = block;
    tails[at] = block === null ? null : blockShortfall(windows, block);
  }
  return { windows, unplannedBytes, located, tails };
}

/** The cues whose blocks are read by their own time, a cluster's cues all or none. */
function timedByCue(windows: WindowIndex, slice: readonly PlannedCue[]): Timed {
  const timed: Timed = new Array(slice.length).fill(undefined);
  let to = 0;
  // The plan is sorted by position, so a cluster's cues stand together.
  while (to < slice.length) {
    const from = to;
    const { clusterPos } = (slice[from] as PlannedCue).cue;
    while (slice[to]?.cue.clusterPos === clusterPos) {
      to += 1;
    }
    const blocks = timedRunOf(windows, slice, from, to);
    if (blocks === null) continue;
    for (let i = 0; i < blocks.length; i += 1) {
      timed[from + i] = blocks[i];
    }
  }
  return timed;
}

function timedRunOf(
  windows: WindowIndex,
  slice: readonly PlannedCue[],
  from: number,
  to: number,
): LocatedBlock[] | null {
  const blocks: LocatedBlock[] = [];
  for (let i = from; i < to; i += 1) {
    const { cue, claim } = slice[i] as PlannedCue;
    const block = locateByCue(windows, cue, claim.track.number);
    if (block === null) return null;
    blocks.push(block);
  }
  return blocks;
}

function unheldHeads(windows: WindowIndex, clusters: Iterable<number>): number[] {
  const unheldAt: number[] = [];
  for (const at of new Set(clusters)) {
    if (windows.find(at, CLUSTER_PROBE_BYTES) === null) unheldAt.push(at);
  }
  return unheldAt;
}

/** Where the leading timed cues' tails fit the budget, as those need no probe and so ride with the probes. */
function leadingTails(
  timed: Timed,
  tails: readonly (ByteRange | null)[],
  budget: number,
): number[] {
  const leading: number[] = [];
  let bytes = 0;
  for (let at = 0; at < timed.length && timed[at] !== undefined; at += 1) {
    const tail = tails[at];
    if (tail === null || tail === undefined) continue;
    if (leading.length > 0 && bytes + tail.length > budget) break;
    leading.push(at);
    bytes += tail.length;
  }
  return leading;
}

/** Runs of cues whose blocks lack at most the budget between them, or one cue that alone lacks more. */
function* groupsOf(tails: readonly (ByteRange | null)[], budget: number): Generator<Group> {
  let from = 0;
  let bytes = 0;
  for (let at = 0; at < tails.length; at += 1) {
    const length = tails[at]?.length ?? 0;
    if (at > from && bytes + length > budget) {
      yield { from, to: at };
      from = at;
      bytes = 0;
    }
    bytes += length;
  }
  yield { from, to: tails.length };
}

async function buy(
  { sized, knobs, head }: RoundInvariants,
  ranges: readonly ByteRange[],
  under: WindowIndex,
  signal: AbortSignal,
): Promise<FetchedGroup> {
  const toBuy = unheld(ranges, head);
  const extra = coalesceAcross(toBuy, NO_STONES, knobs.gapBytes);
  const fetched = await fetchSpans(sized, extra, knobs.concurrency, signal);
  return { windows: new WindowIndex(fetched, undefined, under), unplannedBytes: bytesOf(extra) };
}

async function readGroup(
  windows: WindowIndex,
  slice: readonly PlannedCue[],
  located: readonly (LocatedBlock | null)[],
  { claims, timeline, lend }: RoundInvariants,
): Promise<Frame[]> {
  const frames: Frame[] = [];
  const plain = lend ? lentFrame : plainFrame;
  for (let i = 0; i < slice.length; i += 1) {
    const { index } = (slice[i] as PlannedCue).claim.track;
    const block = located[i] ?? null;
    const stored = block === null ? null : readLocatedFrame(windows, block, claims);
    if (stored === null) throw new RefusalError("unreadable");
    const frame = stored.undo === null ? plain(stored) : await undoneFrame(stored, stored.undo);
    if (typeof frame === "string") throw new RefusalError("unreadable");
    frames.push(frameOn(frame, index, timeline));
  }
  return frames;
}
