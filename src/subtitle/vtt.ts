import type { Frame } from "../frames/contract.js";
import type { Assembler, Spool } from "./spool.js";
import { CR, clockFields, LF, MS_PER_SECOND, padded, timesOf } from "./text.js";

export function startVtt(out: Spool): Assembler {
  out.write("WEBVTT\n");
  return { add: (frame) => writeCue(out, frame) };
}

export function startMatroskaVtt(codecPrivate: Uint8Array | null, out: Spool): Assembler {
  if (codecPrivate === null) {
    out.write("WEBVTT");
  } else {
    out.put(codecPrivate);
  }
  out.write("\n");
  return { add: (frame) => writeMatroskaCue(out, frame) };
}

interface VttCue {
  id: Uint8Array;
  settings: Uint8Array;
  text: Uint8Array;
}

const NOTHING = new Uint8Array(0);

function writeCue(out: Spool, frame: Frame): void {
  const { id, settings, text } = vttCueOf(frame.data);
  const [start, end] = timesOf(frame, MS_PER_SECOND);
  out.write("\n");
  if (id.length > 0) {
    out.put(id);
    out.write("\n");
  }
  out.write(`${vttTime(start)} --> ${vttTime(end)}`);
  if (settings.length > 0) {
    out.write(" ");
    out.put(settings);
  }
  out.write("\n");
  out.put(text);
  out.write("\n");
}

function writeMatroskaCue(out: Spool, frame: Frame): void {
  const additional = frame.additional ?? NOTHING;
  const settingsEnd = lineFeedAt(additional, 0);
  const idEnd = lineFeedAt(additional, settingsEnd + 1);
  const settings = additional.subarray(0, settingsEnd);
  const id = additional.subarray(settingsEnd + 1, idEnd);
  const comments = lineEndsTrimmed(additional.subarray(idEnd + 1));
  const text = lineEndsTrimmed(frame.data);
  const [start, end] = timesOf(frame, MS_PER_SECOND);
  if (comments.length > 0) {
    out.write("\n");
    out.put(comments);
    out.write("\n");
  }
  out.write("\n");
  if (id.length > 0) {
    out.put(id);
    out.write("\n");
  }
  out.write(`${fullVttTime(start)} --> ${fullVttTime(end)}`);
  if (settings.length > 0) {
    out.write(" ");
    out.put(settings);
  }
  out.write("\n");
  out.put(text);
  out.write("\n");
}

function vttCueOf(payload: Uint8Array): VttCue {
  const idEnd = lineEnd(payload, 0);
  const settingsAt = pastBreak(payload, idEnd);
  const settingsEnd = settingsAt === null ? null : lineEnd(payload, settingsAt);
  const textAt = settingsEnd === null ? null : pastBreak(payload, settingsEnd);
  if (settingsAt === null || settingsEnd === null || textAt === null) {
    return { id: NOTHING, settings: NOTHING, text: lineEndsTrimmed(payload) };
  }
  const id = payload.subarray(0, idEnd);
  const settings = payload.subarray(settingsAt, settingsEnd);
  const text = lineEndsTrimmed(payload.subarray(textAt));
  return { id, settings, text };
}

function lineFeedAt(bytes: Uint8Array, from: number): number {
  const at = bytes.indexOf(LF, from);
  return at < 0 ? bytes.length : at;
}

function lineEnd(bytes: Uint8Array, from: number): number {
  let at = from;
  while (at < bytes.length && bytes[at] !== CR && bytes[at] !== LF) {
    at += 1;
  }
  return at;
}

function pastBreak(bytes: Uint8Array, at: number): number | null {
  if (bytes[at] === LF) return at + 1;
  if (bytes[at] === CR && bytes[at + 1] === LF) return at + 2;
  return null;
}

function lineEndsTrimmed(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (bytes[end - 1] === CR || bytes[end - 1] === LF) {
    end -= 1;
  }
  return bytes.subarray(0, end);
}

function vttTime(ms: number): string {
  const { hours, minutes, seconds, fraction } = clockFields(ms, MS_PER_SECOND);
  const belowHours = `${padded(minutes)}:${padded(seconds)}.${padded(fraction, 3)}`;
  return hours === 0 ? belowHours : `${padded(hours)}:${belowHours}`;
}

/** Writes the hours even when they are 0, as mkvextract does. */
function fullVttTime(ms: number): string {
  const { hours, minutes, seconds, fraction } = clockFields(ms, MS_PER_SECOND);
  return `${padded(hours)}:${padded(minutes)}:${padded(seconds)}.${padded(fraction, 3)}`;
}
