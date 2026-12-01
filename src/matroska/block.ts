import type { Element, Window } from "../ebml.ts";
import * as E from "../ebml.ts";
import type { Undo } from "./encoding.ts";
import { ID } from "./ids.ts";

export interface FrameClaim {
  undo: Undo | null;
}

export interface BlockFrame {
  trackNumber: number;
  startTicks: number;
  durationTicks: number | null;
  payload: Uint8Array;
  additional: Uint8Array | null;
}

export interface StoredFrame {
  trackNumber: number;
  startTicks: number;
  durationTicks: number | null;
  stored: Uint8Array;
  additional: Uint8Array | null;
  undo: Undo | null;
}

export type BlockRefusal = "malformed" | "unreadable";

export interface WindowFinder {
  find(at: number, length: number): Window | null;
}

/**
 * A readBlockFrame that stopped "short" for lack of a window resumes the BlockGroup where it stopped
 * when given the same object.
 */
export class GroupScan {
  next = -1;
  blockBody = -1;
  blockSize = 0;
  durationTicks: number | null = null;
  additionsBody = -1;
  additionsSize = 0;

  restart(): this {
    this.next = -1;
    this.blockBody = -1;
    this.blockSize = 0;
    this.durationTicks = null;
    this.additionsBody = -1;
    this.additionsSize = 0;
    return this;
  }

  mayAsk(window: Window): boolean {
    const reach = E.reachOf(window);
    if (reach > this.next) return true;
    return (
      overlaps(window, this.blockBody, this.blockSize) ||
      overlaps(window, this.additionsBody, this.additionsSize)
    );
  }
}

export const FRAME_IDS: ReadonlySet<number> = new Set([
  ID.cluster.SIMPLE_BLOCK,
  ID.cluster.BLOCK_GROUP,
]);

// readBlockFrame uses and releases it synchronously,
// so calls that do not resume a scan can share it without mixing.
const ONE_PASS = new GroupScan();

/**
 * Returns null for a track not in `claims`, and the reason when it does not read the frame.
 * It looks up ranges outside the held window in `finder`, and returns "short" if `finder` lacks them too.
 */
export function readBlockFrame(
  outer: Element,
  clusterTicks: number,
  held: Window,
  claims: ReadonlyMap<number, FrameClaim>,
  finder: WindowFinder,
  scan: GroupScan = ONE_PASS.restart(),
): StoredFrame | null | BlockRefusal | "short" {
  let window: Window | null = held;
  let body = outer.body;
  let size = outer.size;
  let durationTicks: number | null = null;
  let additionsBody = -1;
  let additionsSize = 0;
  if (outer.id === ID.cluster.BLOCK_GROUP) {
    if (scan.next < 0) {
      const probeBytes = Math.min(outer.size, BLOCK_GROUP_PROBE_BYTES);
      window = covering(window, held, outer.body, probeBytes, finder);
      if (window === null) return "short";
      scan.next = outer.body;
    }
    const field = E.elementCursor();
    while (scan.next < outer.next) {
      const need = E.headerNeed(scan.next, outer.next);
      window = covering(window, held, scan.next, need, finder);
      if (window === null) return "short";
      if (!E.fitsInto(window, scan.next, outer.next, field)) return "malformed";
      if (field.id === ID.blockGroup.BLOCK) {
        scan.blockBody = field.body;
        scan.blockSize = field.size;
      } else if (field.id === ID.blockGroup.BLOCK_DURATION) {
        window = covering(window, held, field.body, field.size, finder);
        if (window === null) return "short";
        scan.durationTicks = E.readUintAt(window, field.body, field.size);
      } else if (field.id === ID.blockGroup.BLOCK_ADDITIONS) {
        scan.additionsBody = field.body;
        scan.additionsSize = field.size;
      }
      scan.next = field.next;
    }
    if (scan.blockBody < 0) return "malformed";
    body = scan.blockBody;
    size = scan.blockSize;
    durationTicks = scan.durationTicks;
    additionsBody = scan.additionsBody;
    additionsSize = scan.additionsSize;
  }
  const headNeed = headBytes(size);
  window = covering(window, held, body, headNeed, finder);
  if (window === null) return "short";
  if (!readTrackNumber(window, body, size)) return "malformed";
  const { trackNumber, numberBytes } = HEAD;
  const claim = claims.get(trackNumber);
  if (claim === undefined) return null;
  const start = body + numberBytes - window.at;
  const payloadAt = body + numberBytes + TIME_AND_FLAGS_BYTES;
  const payloadSize = size - (numberBytes + TIME_AND_FLAGS_BYTES);
  const payload = covering(window, held, payloadAt, payloadSize, finder);
  if (payload === null) return "short";
  const stored = E.readBytes(payload, payloadAt, payloadSize);
  let additional: Uint8Array | null = null;
  if (additionsBody >= 0) {
    const additions = covering(payload, held, additionsBody, additionsSize, finder);
    if (additions === null) return "short";
    additional = firstAdditional(additions, additionsBody, additionsSize);
  }
  const startTicks = clusterTicks + relTicksAt(window.bytes, start);
  return { trackNumber, startTicks, durationTicks, stored, additional, undo: claim.undo };
}

/** Lends the bytes only on the index path, which reuses no window. */
export function lentFrame(frame: StoredFrame): BlockFrame {
  const { trackNumber, startTicks, durationTicks, stored, additional } = frame;
  return { trackNumber, startTicks, durationTicks, payload: stored, additional };
}

export function plainFrame(frame: StoredFrame): BlockFrame {
  const { trackNumber, startTicks, durationTicks, stored, additional } = frame;
  const payload = stored.slice();
  return { trackNumber, startTicks, durationTicks, payload, additional };
}

export async function undoneFrame(
  frame: StoredFrame,
  undo: Undo,
): Promise<BlockFrame | BlockRefusal> {
  const { trackNumber, startTicks, durationTicks, stored, additional } = frame;
  // mkvmerge applies the track's compression to BlockAdditional too.
  const undoing = Promise.all([undo(stored), additional === null ? null : undo(additional)]);
  let payload: Uint8Array;
  let undone: Uint8Array | null;
  try {
    [payload, undone] = await undoing;
  } catch {
    // Inflation past the cap also fails here, so this does not tell spec violations apart.
    return "unreadable";
  }
  return { trackNumber, startTicks, durationTicks, payload, additional: undone };
}

export function relTicksIfTrack(
  window: Window,
  outer: E.ElementCursor,
  trackNumber: number,
): number | null {
  let body = outer.body;
  let size = outer.size;
  if (outer.id === ID.cluster.BLOCK_GROUP) {
    const fits = E.fitsInto(window, outer.body, outer.next, INNER);
    if (!fits || INNER.id !== ID.blockGroup.BLOCK) return null;
    body = INNER.body;
    size = INNER.size;
  }
  const need = headBytes(size);
  if (!E.covers(window, body, need) || !readTrackNumber(window, body, size)) return null;
  if (HEAD.trackNumber !== trackNumber) return null;
  return relTicksAt(window.bytes, body + HEAD.numberBytes - window.at);
}

export function skipsUnclaimed(
  window: Window,
  el: E.ElementCursor,
  claims: ReadonlyMap<number, FrameClaim>,
): boolean {
  if (el.id !== ID.cluster.SIMPLE_BLOCK) return false;
  const need = headBytes(el.size);
  if (!E.covers(window, el.body, need)) return false;
  return readTrackNumber(window, el.body, el.size) && !claims.has(HEAD.trackNumber);
}

const TIME_AND_FLAGS_BYTES = 3;

const MAX_BLOCK_HEAD_BYTES = E.MAX_VINT_BYTES + TIME_AND_FLAGS_BYTES;

const BLOCK_GROUP_PROBE_BYTES = 256;

const HEAD = { trackNumber: 0, numberBytes: 0 };

const INNER = E.elementCursor();

// This code also ships in the browser bundle, so `Buffer.readInt16BE` is not available.
const relTicksAt = (bytes: Uint8Array, start: number): number =>
  ((((bytes[start] as number) << 8) | (bytes[start + 1] as number)) << 16) >> 16;

const headBytes = (size: number): number => Math.min(MAX_BLOCK_HEAD_BYTES, size);

/** The window must cover headBytes(size). */
function readTrackNumber(window: Window, body: number, size: number): boolean {
  const numberBytes = E.heldVintLength(window, body);
  if (numberBytes === 0 || numberBytes > size) return false;
  HEAD.trackNumber = E.sizeVintAt(window, body, numberBytes);
  HEAD.numberBytes = numberBytes;
  return true;
}

function firstAdditional(window: Window, body: number, size: number): Uint8Array | null {
  for (const more of E.children(window, body, size)) {
    if (more.id !== ID.blockMore.ENTRY) continue;
    let addId = 1;
    let bytes: Uint8Array | null = null;
    for (const field of E.children(window, more.body, more.size)) {
      if (field.id === ID.blockMore.ADD_ID) {
        addId = E.readUint(window, field);
      } else if (field.id === ID.blockMore.ADDITIONAL) {
        bytes = E.readBytes(window, field.body, field.size).slice();
      }
    }
    if (addId === 1 && bytes !== null) return bytes;
  }
  return null;
}

function overlaps(window: Window, at: number, size: number): boolean {
  return at >= 0 && window.at < at + size && E.reachOf(window) > at;
}

function covering(
  window: Window,
  held: Window,
  at: number,
  length: number,
  finder: WindowFinder,
): Window | null {
  if (E.covers(window, at, length)) return window;
  return E.covers(held, at, length) ? held : finder.find(at, length);
}
