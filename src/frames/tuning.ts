import { givenSignal } from "../io/abort.js";
import type { IndexFetch, Trip, WalkFetch } from "../io/source.js";
import type { FrameOptions, FramePreset, FrameVia } from "./contract.js";

export interface SettledFrameOptions {
  via: FrameVia;
  strict: boolean;
  knobsForIndex: IndexFetch;
  knobsForWalk: WalkFetch;
  onProgress: FrameOptions["onProgress"];
  signal: AbortSignal | undefined;
}

export function settledFrameOptions(options: FrameOptions, trip: Trip): SettledFrameOptions {
  const via = options.via ?? FRAME_DEFAULTS.via;
  if (!FRAME_VIAS.has(via)) throw new TypeError(`unknown via ${String(via)}`);
  const strict = options.strict ?? FRAME_DEFAULTS.strict;
  if (typeof strict !== "boolean") throw new TypeError(`strict ${String(strict)} is not a boolean`);
  const preset = options.preset ?? FRAME_DEFAULTS.preset;
  if (!Object.hasOwn(TUNING, preset)) throw new TypeError(`unknown preset ${String(preset)}`);
  const shipped = TUNING[preset][trip];
  const { concurrency } = options;
  const knobsForIndex = {
    gapBytes: shipped.gapBytes,
    concurrency: checkedConcurrency(concurrency, INDEX_CONCURRENCY),
  };
  const knobsForWalk = {
    blockAheadBytes: shipped.blockAheadBytes,
    concurrency: checkedConcurrency(concurrency, shipped.concurrency),
  };
  const { onProgress } = options;
  const signal = givenSignal(options.signal);
  return { via, strict, knobsForIndex, knobsForWalk, onProgress, signal };
}

type TuningByTrip = Record<Trip, FetchKnobs>;

/** What a preset settles for one trip, where concurrency is the walk's reads in flight; the index buys with INDEX_CONCURRENCY. */
interface FetchKnobs extends Pick<IndexFetch, "gapBytes">, WalkFetch {}

const FRAME_DEFAULTS: Readonly<Required<Pick<FrameOptions, "via" | "preset" | "strict">>> = {
  via: "both",
  preset: "balanced",
  strict: false,
};

const MAX_CONCURRENCY = 64;

const FRAME_VIAS = new Set<FrameVia>(["both", "index", "walk"]);

const INDEX_CONCURRENCY = 16;

const TRIP_BLIND: FetchKnobs = {
  gapBytes: 0,
  blockAheadBytes: 0,
  concurrency: 16,
};

const LOCAL_KNOBS: FetchKnobs = {
  gapBytes: 8 * 1024,
  blockAheadBytes: 2 * 1024 ** 2,
  concurrency: 8,
};

const MOUNT_KNOBS: FetchKnobs = {
  gapBytes: 16 * 1024,
  blockAheadBytes: 8 * 1024,
  concurrency: 16,
};

const REMOTE_KNOBS: FetchKnobs = {
  gapBytes: 32 * 1024,
  blockAheadBytes: 8 * 1024,
  concurrency: 16,
};

const TUNING: Record<FramePreset, TuningByTrip> = {
  leanest: { local: TRIP_BLIND, mount: TRIP_BLIND, remote: TRIP_BLIND },
  balanced: { local: LOCAL_KNOBS, mount: MOUNT_KNOBS, remote: REMOTE_KNOBS },
  fastest: {
    local: LOCAL_KNOBS,
    mount: { ...MOUNT_KNOBS, blockAheadBytes: 16 * 1024 },
    remote: { ...REMOTE_KNOBS, blockAheadBytes: 64 * 1024 },
  },
};

function checkedConcurrency(given: number | undefined, shipped: number): number {
  const concurrency = given ?? shipped;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency ${String(concurrency)} is not an integer of at least 1`);
  }
  return Math.min(concurrency, MAX_CONCURRENCY);
}
