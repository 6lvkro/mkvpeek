import type { Frame } from "../frames/contract.js";
import type { Track } from "../vocabulary.js";
import type { Assembler, Spool } from "./spool.js";
import { CR, clockFields, LF, timesOf } from "./text.js";

interface Script {
  bytes: Uint8Array;
  format: Dialect;
}

export function substationScript(track: Track): Script | null {
  if (track.codecPrivate === null) return null;
  const bytes = track.codecPrivate;
  const format = indexOfAscii(bytes, "\n[V4+ Styles]") < 0 ? "ssa" : "ass";
  return { bytes, format };
}

export function startSubstation({ bytes: script, format }: Script, out: Spool): Assembler {
  const { prefix } = DIALECTS[format];
  const eventsAt = indexOfAscii(script, "\n[Events]");
  const formatAt = eventsAt < 0 ? -1 : indexOfAscii(script, "Format:", eventsAt);
  const formatEnd = formatAt < 0 ? -1 : script.indexOf(LF, formatAt);
  const headEnd = formatEnd < 0 ? script.length : formatEnd + 1;
  const head = lines(script.subarray(0, headEnd));
  const trailer = lines(script.subarray(headEnd));
  const opening = `Dialogue: ${prefix}`;
  out.put(head);
  const order = new ReadOrder();
  const add = (frame: Frame) => {
    const dialogue = dialogueOf(frame, prefix);
    const released = order.admit(dialogue, out.lending);
    writeDialogues(out, opening, released);
  };
  const end = () => {
    const rest = order.drain();
    writeDialogues(out, opening, rest);
    out.put(trailer);
  };
  return { add, end };
}

type Dialect = keyof typeof DIALECTS;

interface QueuedDialogue extends Dialogue {
  arrival: number;
}

interface Dialogue {
  order: number;
  layer: string;
  start: number;
  end: number;
  text: Uint8Array;
}

interface LeadingNumber {
  value: number;
  end: number;
}

/** Lines in ReadOrder, each queued until every ReadOrder before it is out. */
class ReadOrder {
  readonly #queue: QueuedDialogue[] = [];
  #expected = 0;
  #arrivals = 0;

  admit(dialogue: Dialogue, lent: boolean): Dialogue[] {
    const arrival = this.#arrivals;
    this.#arrivals += 1;
    if (this.#queue.length === 0 && dialogue.order === this.#expected) {
      this.#expected += 1;
      return [dialogue];
    }
    const text = lent ? dialogue.text.slice() : dialogue.text;
    const queued = { ...dialogue, text, arrival };
    enqueue(this.#queue, queued);
    const released = [];
    while (this.#queue[0]?.order === this.#expected) {
      released.push(dequeue(this.#queue));
      this.#expected += 1;
    }
    return released;
  }

  drain(): Dialogue[] {
    const rest = [];
    while (this.#queue.length > 0) rest.push(dequeue(this.#queue));
    return rest;
  }
}

const CS_PER_SECOND = 100;

const LAST_SUBSTATION_CS = 10 * 3600 * CS_PER_SECOND - 1;

/** For each dialect, the prefix before the first column's value in a Dialogue line. */
const DIALECTS = {
  ass: { prefix: "" },
  ssa: { prefix: "Marked=" },
} as const;

/** H:MM:SS.CC, whose hours the ten-hour cap keeps to one digit. */
const TIME_BYTES = 10;

/** The commas after the Layer and the two times, and the LF after the text. */
const LINE_PUNCTUATION_BYTES = 4;

const COMMA = 0x2c;
const COLON = 0x3a;
const DOT = 0x2e;
const MINUS = 0x2d;
const ZERO = 0x30;
const NINE = 0x39;

const isDigit = (byte: number): boolean => byte >= ZERO && byte <= NINE;

const precedes = (a: QueuedDialogue, b: QueuedDialogue): boolean =>
  a.order < b.order || (a.order === b.order && a.arrival < b.arrival);

/** CRLF and LF end a line, and each is written ending in LF. */
function lines(bytes: Uint8Array): Uint8Array {
  const written = new Uint8Array(bytes.length + 1);
  let size = 0;
  let at = 0;
  while (at < bytes.length) {
    const feed = bytes.indexOf(LF, at);
    const end = feed < 0 ? bytes.length : feed;
    const stop = end > at && bytes[end - 1] === CR ? end - 1 : end;
    const line = bytes.subarray(at, stop);
    written.set(line, size);
    size += stop - at;
    written[size] = LF;
    size += 1;
    at = end + 1;
  }
  return written.subarray(0, size);
}

/** A field stops at a NUL as at any byte not its own, so only the text is cut at the first one. */
function dialogueOf(frame: Frame, prefix: string): Dialogue {
  const { data } = frame;
  const nul = data.indexOf(0);
  const order = leadingNumber(data, 0);
  const fieldAt = past(data, order.end, ",");
  // A call with an empty prefix still costs every frame, so a dialect with nothing to skip makes none.
  const layerAt = prefix === "" ? fieldAt : past(data, fieldAt, prefix);
  const layer = leadingNumber(data, layerAt);
  const restAt = past(data, layer.end, ",");
  let restEnd = nul < 0 ? data.length : nul;
  while (data[restEnd - 1] === CR || data[restEnd - 1] === LF) {
    restEnd -= 1;
  }
  const text = data.subarray(restAt, restEnd);
  const [start, end] = timesOf(frame, CS_PER_SECOND);
  return { order: order.value, layer: String(layer.value), start, end, text };
}

function indexOfAscii(bytes: Uint8Array, ascii: string, from = 0): number {
  for (let at = from; at + ascii.length <= bytes.length; at += 1) {
    if (past(bytes, at, ascii) !== at) return at;
  }
  return -1;
}

function past(bytes: Uint8Array, at: number, prefix: string): number {
  for (let k = 0; k < prefix.length; k += 1) {
    if (bytes[at + k] !== prefix.charCodeAt(k)) return at;
  }
  return at + prefix.length;
}

function leadingNumber(bytes: Uint8Array, at: number): LeadingNumber {
  const negative = bytes[at] === MINUS;
  let end = negative ? at + 1 : at;
  let value = 0;
  while (isDigit(bytes[end] as number)) {
    value = value * 10 + ((bytes[end] as number) - ZERO);
    end += 1;
  }
  return { value: negative ? -value : value, end };
}

/** The queue is a heap whose root goes out first. */
function enqueue(heap: QueuedDialogue[], queued: QueuedDialogue): void {
  heap.push(queued);
  let at = heap.length - 1;
  while (at > 0) {
    const parent = (at - 1) >> 1;
    const above = heap[parent] as QueuedDialogue;
    if (!precedes(queued, above)) return;
    heap[at] = above;
    heap[parent] = queued;
    at = parent;
  }
}

function dequeue(heap: QueuedDialogue[]): QueuedDialogue {
  const first = heap[0] as QueuedDialogue;
  const last = heap.pop() as QueuedDialogue;
  if (heap.length === 0) return first;
  heap[0] = last;
  let at = 0;
  for (;;) {
    const left = 2 * at + 1;
    let least = at;
    if (
      left < heap.length &&
      precedes(heap[left] as QueuedDialogue, heap[least] as QueuedDialogue)
    ) {
      least = left;
    }
    if (
      left + 1 < heap.length &&
      precedes(heap[left + 1] as QueuedDialogue, heap[least] as QueuedDialogue)
    ) {
      least = left + 1;
    }
    if (least === at) return first;
    heap[at] = heap[least] as QueuedDialogue;
    heap[least] = last;
    at = least;
  }
}

function writeDialogues(out: Spool, opening: string, dialogues: readonly Dialogue[]): void {
  let size = 0;
  for (const { layer, text } of dialogues) {
    size += opening.length + layer.length + 2 * TIME_BYTES + text.length;
    size += LINE_PUNCTUATION_BYTES;
  }
  let at = out.reserve(size);
  for (const dialogue of dialogues) {
    at = writeDialogue(out.chunk, at, opening, dialogue);
  }
}

function writeDialogue(bytes: Uint8Array, at: number, opening: string, dialogue: Dialogue): number {
  const { layer, start, end, text } = dialogue;
  let next = writeAscii(bytes, at, opening);
  next = writeAscii(bytes, next, layer);
  bytes[next] = COMMA;
  next = writeTime(bytes, next + 1, start);
  bytes[next] = COMMA;
  next = writeTime(bytes, next + 1, end);
  bytes[next] = COMMA;
  bytes.set(text, next + 1);
  next += 1 + text.length;
  bytes[next] = LF;
  return next + 1;
}

function writeAscii(bytes: Uint8Array, at: number, ascii: string): number {
  for (let k = 0; k < ascii.length; k += 1) {
    bytes[at + k] = ascii.charCodeAt(k);
  }
  return at + ascii.length;
}

function writeTime(bytes: Uint8Array, at: number, cs: number): number {
  const capped = Math.min(cs, LAST_SUBSTATION_CS);
  const { hours, minutes, seconds, fraction } = clockFields(capped, CS_PER_SECOND);
  bytes[at] = ZERO + hours;
  bytes[at + 1] = COLON;
  writeTwoDigits(bytes, at + 2, minutes);
  bytes[at + 4] = COLON;
  writeTwoDigits(bytes, at + 5, seconds);
  bytes[at + 7] = DOT;
  writeTwoDigits(bytes, at + 8, fraction);
  return at + TIME_BYTES;
}

function writeTwoDigits(bytes: Uint8Array, at: number, value: number): void {
  bytes[at] = ZERO + Math.floor(value / 10);
  bytes[at + 1] = ZERO + (value % 10);
}
