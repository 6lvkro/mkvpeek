import type { Frame } from "../frames/contract.ts";
import type { Assembler, Spool } from "./spool.ts";
import { CR, clockFields, LF, MS_PER_SECOND, padded, timesOf } from "./text.ts";

export function startVtt(out: Spool): Assembler {
  out.write("WEBVTT\n");
  const add = (frame: Frame) => {
    const cue = vttCueOf(frame.data);
    writeCue(out, frame, cue, vttTime);
  };
  return { add };
}

export function startMatroskaVtt(codecPrivate: Uint8Array | null, out: Spool): Assembler {
  if (codecPrivate === null) {
    out.write("WEBVTT");
  } else {
    out.put(codecPrivate);
  }
  out.write("\n");
  const add = (frame: Frame) => {
    const cue = matroskaCueOf(frame);
    writeCue(out, frame, cue, fullVttTime);
  };
  return { add };
}

interface VttCue {
  comments: Uint8Array;
  id: Uint8Array;
  settings: Uint8Array;
  text: Uint8Array;
}

const NOTHING = new Uint8Array(0);

function writeCue(out: Spool, frame: Frame, cue: VttCue, time: (ms: number) => string): void {
  const [start, end] = timesOf(frame, MS_PER_SECOND);
  if (cue.comments.length > 0) {
    out.write("\n");
    out.put(cue.comments);
    out.write("\n");
  }
  out.write("\n");
  if (cue.id.length > 0) {
    out.put(cue.id);
    out.write("\n");
  }
  out.write(`${time(start)} --> ${time(end)}`);
  if (cue.settings.length > 0) {
    out.write(" ");
    out.put(cue.settings);
  }
  out.write("\n");
  out.put(cue.text);
  out.write("\n");
}

function vttCueOf(payload: Uint8Array): VttCue {
  const idEnd = lineEnd(payload, 0);
  const settingsAt = pastBreak(payload, idEnd);
  const settingsEnd = settingsAt === null ? null : lineEnd(payload, settingsAt);
  const textAt = settingsEnd === null ? null : pastBreak(payload, settingsEnd);
  if (settingsAt === null || settingsEnd === null || textAt === null) {
    return { comments: NOTHING, id: NOTHING, settings: NOTHING, text: lineEndsTrimmed(payload) };
  }
  const id = payload.subarray(0, idEnd);
  const settings = payload.subarray(settingsAt, settingsEnd);
  const text = lineEndsTrimmed(payload.subarray(textAt));
  return { comments: NOTHING, id, settings, text };
}

function matroskaCueOf(frame: Frame): VttCue {
  const additional = frame.additional ?? NOTHING;
  const settingsEnd = lineFeedAt(additional, 0);
  const idEnd = lineFeedAt(additional, settingsEnd + 1);
  const settings = additional.subarray(0, settingsEnd);
  const id = additional.subarray(settingsEnd + 1, idEnd);
  const comments = lineEndsTrimmed(additional.subarray(idEnd + 1));
  return { comments, id, settings, text: lineEndsTrimmed(frame.data) };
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
