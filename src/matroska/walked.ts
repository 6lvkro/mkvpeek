import type { Element, OpenElement, Window } from "../ebml.ts";
import * as E from "../ebml.ts";
import type { Job } from "../io/lanes.ts";
import type { ByteRange, SizedSource, WalkFetch } from "../io/source.ts";
import { heldOrRead, holds, type Loaned, type WindowPool, windowPool } from "../io/windows.ts";
import {
  type BlockFrame,
  type BlockRefusal,
  FRAME_IDS,
  type FrameClaim,
  GroupScan,
  plainFrame,
  readBlockFrame,
  skipsUnclaimed,
  undoneFrame,
  type WindowFinder,
} from "./block.ts";
import { CLUSTER_PROBE_BYTES, hopTopLevel, type Located, readClusterTicks } from "./chain.ts";
import type { CuePosition } from "./cues.ts";
import { ID } from "./ids.ts";

/** The cluster a walk takes over at from another read, and the body offset its blocks must lie past. */
export type WalkFrom = Pick<CuePosition, "clusterPos" | "relPos">;

export type ClusterWalk = { frames: BlockFrame[]; at: number; end: number } | BlockRefusal;

/**
 * A sizeless cluster's end is known only by walking it, which the next hop waits on,
 * so it is walked here and given out as an answer.
 */
export async function* clusterJobs(
  opened: Located,
  claims: ReadonlyMap<number, FrameClaim>,
  knobs: WalkFetch,
  signal: AbortSignal,
  from?: WalkFrom,
): AsyncGenerator<Job<ClusterWalk>> {
  const fileSize = opened.head.fileSize;
  const slotBytes = Math.min(knobs.blockAheadBytes, fileSize);
  const pool = windowPool(slotBytes, knobs.concurrency + 4);
  const sized = { source: opened.source, fileSize };
  const walk: WalkInvariants = { sized, claims, knobs, head: opened.head, signal, from };
  const walked = async ({ span, window }: HoppedCluster): Promise<ClusterWalk> => {
    const outcome = await walkCluster(walk, span, pool, window);
    if (typeof outcome === "string") return outcome;
    outcome.carried.release?.();
    return { frames: outcome.frames, at: span.at, end: outcome.end };
  };
  let seed: Loaned | undefined;
  try {
    let pos = from?.clusterPos ?? opened.segment.body;
    for (;;) {
      let openCluster: HoppedCluster | null = null;
      for await (const { at, el, window } of hopTopLevel(opened, signal, pos)) {
        if (el.id !== ID.segment.CLUSTER) continue;
        if ("open" in el) {
          openCluster = { span: { at, el, end: opened.segment.end }, window };
          break;
        }
        const hopped = { span: { at, el, end: el.next }, window };
        yield { run: () => walked(hopped) };
      }
      if (openCluster === null) return;
      const { span, window } = openCluster;
      const outcome = await walkCluster(walk, span, pool, seed ?? window);
      if (typeof outcome === "string") {
        yield { answer: outcome };
        return;
      }
      if (seed !== undefined && outcome.carried !== seed) seed.release?.();
      seed = outcome.carried;
      yield { answer: { frames: outcome.frames, at: span.at, end: outcome.end } };
      pos = outcome.end;
    }
  } finally {
    seed?.release?.();
  }
}

interface WalkInvariants {
  sized: SizedSource;
  claims: ReadonlyMap<number, FrameClaim>;
  knobs: WalkFetch;
  head: Window;
  signal: AbortSignal;
  from: WalkFrom | undefined;
}

type WalkedCluster = (SweptFrames & { carried: Loaned }) | BlockRefusal;

interface SweptFrames {
  frames: BlockFrame[];
  end: number;
}

/** Its window is the one the hop read the head from, and the walk's first probe. */
interface HoppedCluster {
  span: ClusterSpan;
  window: Window;
}

/** For a cluster without a size, `end` is the end of the Segment. */
interface ClusterSpan {
  at: number;
  el: Element | OpenElement;
  end: number;
}

interface Loans {
  pool: WindowPool;
  ledger: Set<Loaned>;
}

/** Hands back the windows bought for one block by range. Those a resumed read can no longer ask for are dropped. */
class BoughtWindows implements WindowFinder {
  readonly missed: ByteRange = { at: 0, length: 0 };
  #bought: Window[] = [];

  find(at: number, length: number): Window | null {
    for (let i = this.#bought.length - 1; i >= 0; i -= 1) {
      const window = this.#bought[i] as Window;
      if (E.covers(window, at, length)) return window;
    }
    this.missed.at = at;
    this.missed.length = length;
    return null;
  }

  keep(window: Window, scan: GroupScan): void {
    this.#bought = this.#bought.filter((held) => scan.mayAsk(held));
    this.#bought.push(window);
  }

  clear(): void {
    this.#bought = [];
  }
}

/**
 * The IDs that end a cluster of unknown size.
 *
 * @see {@link https://www.rfc-editor.org/info/rfc8794/#section-6.2}
 */
const OPEN_CLUSTER_ENDS = new Set<number>([
  ...Object.values(ID.root),
  ...Object.values(ID.segment),
]);

const BLOCK_PROBE_BYTES = 32;

async function walkCluster(
  walk: WalkInvariants,
  span: ClusterSpan,
  pool: WindowPool,
  seed?: Loaned,
): Promise<WalkedCluster> {
  const ledger = new Set<Loaned>();
  let outcome: WalkedCluster | undefined;
  try {
    outcome = await walkSpan(walk, span, { pool, ledger }, seed);
    return outcome;
  } finally {
    if (outcome !== undefined && typeof outcome !== "string") ledger.delete(outcome.carried);
    for (const window of ledger) window.release?.();
  }
}

async function walkSpan(
  { sized, claims, knobs, head, signal, from }: WalkInvariants,
  span: ClusterSpan,
  { pool, ledger }: Loans,
  seed?: Loaned,
): Promise<WalkedCluster> {
  const widthFor = (at: number, need: number) => {
    const bound = Math.min(knobs.blockAheadBytes, span.end - at);
    return Math.max(need, bound);
  };
  const firstWidth = widthFor(span.at, CLUSTER_PROBE_BYTES);
  const fetchWindow = async (at: number, width: number) => {
    const window = await heldOrRead(sized.source, at, width, head, signal, pool);
    if (window.release !== undefined) ledger.add(window);
    return window;
  };
  const adopted = seed !== undefined && holds(seed, span.at, firstWidth) ? seed : null;
  // A Window so that nothing here releases it, as the ledger releases what was lent.
  let carried: Window = adopted ?? (await fetchWindow(span.at, firstWidth));
  const clusterTicks = readClusterTicks(carried, span.el);
  if (clusterTicks === null) return "malformed";

  const frames: BlockFrame[] = [];
  const handedThrough = from !== undefined && span.at === from.clusterPos ? from.relPos : -1;
  let pos = span.el.body;
  const supply = async (at: number, need: number) => {
    const width = widthFor(at, need);
    const window = await fetchWindow(at, width);
    if (E.reachOf(window) > E.reachOf(carried)) {
      carried = window;
    }
    return window;
  };
  const bought = new BoughtWindows();
  const scan = new GroupScan();
  const cursor = E.elementCursor();
  while (pos < span.end) {
    const need = Math.min(BLOCK_PROBE_BYTES, span.end - pos);
    const window = E.covers(carried, pos, need) ? carried : await supply(pos, need);
    if (!E.readElementInto(window, pos, cursor)) return "malformed";
    const { id, next } = cursor;
    if ("open" in span.el && OPEN_CLUSTER_ENDS.has(id)) return { frames, end: pos, carried };
    if (cursor.open) return "malformed";
    const handed = FRAME_IDS.has(id) && pos - span.el.body > handedThrough;
    if (handed && !skipsUnclaimed(window, cursor, claims)) {
      const el = { id, size: cursor.size, body: cursor.body, next };
      bought.clear();
      scan.restart();
      let stored = readBlockFrame(el, clusterTicks, window, claims, bought, scan);
      while (stored === "short") {
        const { at, length } = bought.missed;
        const supplied = await supply(at, length);
        bought.keep(supplied, scan);
        stored = readBlockFrame(el, clusterTicks, window, claims, bought, scan);
      }
      if (typeof stored === "string") return stored;
      if (stored !== null) {
        const frame =
          stored.undo === null ? plainFrame(stored) : await undoneFrame(stored, stored.undo);
        if (typeof frame === "string") return frame;
        frames.push(frame);
      }
    }
    pos = next;
  }
  return { frames, end: span.end, carried };
}
