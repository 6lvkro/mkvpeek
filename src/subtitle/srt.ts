import type { Frame } from "../frames/contract.js";
import type { Assembler, Spool } from "./spool.js";
import { clockFields, MS_PER_SECOND, padded, timesOf } from "./text.js";

export function startSrt(out: Spool): Assembler {
  let number = 0;
  const add = (frame: Frame) => {
    number += 1;
    const [start, end] = timesOf(frame, MS_PER_SECOND);
    out.write(`${String(number)}\n${srtTime(start)} --> ${srtTime(end)}\n`);
    out.put(frame.data);
    out.write("\n\n");
  };
  return { add };
}

function srtTime(ms: number): string {
  const { hours, minutes, seconds, fraction } = clockFields(ms, MS_PER_SECOND);
  return `${padded(hours)}:${padded(minutes)}:${padded(seconds)},${padded(fraction, 3)}`;
}
