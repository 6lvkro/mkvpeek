import type { Frame } from "../frames/contract.js";
import type { Assembler, Spool } from "./spool.js";
import { clockFields, MS_PER_SECOND, padded, timesOf, UTF8 } from "./text.js";

export function startVtt(out: Spool): Assembler {
  out.write("WEBVTT\n");
  return { add: (frame) => out.write(cueBlock(frame)) };
}

export function startMatroskaVtt(codecPrivate: Uint8Array | null, out: Spool): Assembler {
  const header = codecPrivate === null ? "WEBVTT" : UTF8.decode(codecPrivate);
  out.write(`${header}\n`);
  return { add: (frame) => out.write(matroskaCueBlock(frame)) };
}

interface VttCue {
  id: string;
  settings: string;
  text: string;
}

function cueBlock(frame: Frame): string {
  const { id, settings, text } = vttCueOf(UTF8.decode(frame.data));
  const [start, end] = timesOf(frame, MS_PER_SECOND);
  const idLine = id === "" ? "" : `${id}\n`;
  const timingTail = settings === "" ? "" : ` ${settings}`;
  return `\n${idLine}${vttTime(start)} --> ${vttTime(end)}${timingTail}\n${text}\n`;
}

function matroskaCueBlock(frame: Frame): string {
  const additional = frame.additional === undefined ? "" : UTF8.decode(frame.additional);
  const [settings = "", id = "", ...rest] = additional.split("\n");
  const comments = lineEndsTrimmed(rest.join("\n"));
  const [start, end] = timesOf(frame, MS_PER_SECOND);
  const commentBlock = comments === "" ? "" : `\n${comments}\n`;
  const idLine = id === "" ? "" : `${id}\n`;
  const timingTail = settings === "" ? "" : ` ${settings}`;
  const text = lineEndsTrimmed(UTF8.decode(frame.data));
  return `${commentBlock}\n${idLine}${fullVttTime(start)} --> ${fullVttTime(end)}${timingTail}\n${text}\n`;
}

function vttCueOf(payload: string): VttCue {
  const match = /^([^\r\n]*)\r?\n([^\r\n]*)\r?\n/.exec(payload);
  if (match === null) return { id: "", settings: "", text: lineEndsTrimmed(payload) };
  const id = match[1] as string;
  const settings = match[2] as string;
  return { id, settings, text: lineEndsTrimmed(payload.slice(match[0].length)) };
}

function lineEndsTrimmed(text: string): string {
  let end = text.length;
  while (text[end - 1] === "\r" || text[end - 1] === "\n") {
    end -= 1;
  }
  return text.slice(0, end);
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
