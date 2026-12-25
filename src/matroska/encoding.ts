/** Undoes zlib and header stripping, but not encryption or the other compressions. */

import type { Element, Window } from "../ebml.ts";
import * as E from "../ebml.ts";
import type { Inflate } from "../io/source.ts";
import { ID } from "./ids.ts";

export interface ContentEncoding {
  scope: number;
  /** Null for encryption, or for a type this reader does not know. */
  compression: ContentCompression | null;
}

/** Returns a new buffer that shares no memory with the input. */
export type Undo = (stored: Uint8Array) => Promise<Uint8Array>;

interface ContentCompression {
  algo: number;
  settings: Uint8Array | null;
}

export const FRAMES_SCOPE = 1;

export const CODEC_PRIVATE_SCOPE = 2;

/** The same as the size at which ffmpeg stops growing a frame buffer. */
export const MAX_INFLATED_BYTES = 10_000_000;

export function encodingsIn(window: Window, list: Element): ContentEncoding[] {
  const encodings: ContentEncoding[] = [];
  for (const el of E.children(window, list.body, list.size)) {
    if (el.id === ID.contentEncoding.ENCODING) {
      if (encodings.length === MAX_CONTENT_ENCODINGS) throw new E.GrammarError();
      encodings.push(encodingOf(window, el));
    }
  }
  return encodings;
}

export function undoFor(
  encodings: readonly ContentEncoding[],
  scope: number,
  inflate: Inflate,
): Undo | null | false {
  const covering = encodings.filter((encoding) => (encoding.scope & scope) !== 0);
  const steps = covering.map((encoding) => stepOf(encoding, inflate));
  const undos = steps.filter((step) => step !== null);
  if (undos.length < steps.length) return false;
  if (undos.length === 0) return null;
  return async (stored) => {
    const most = Math.min(MAX_INFLATED_BYTES, MAX_AMPLIFICATION * stored.length);
    let bytes = stored;
    for (const undo of undos) {
      bytes = await undo(bytes, most);
    }
    return bytes;
  };
}

const ZLIB_ALGO = 0;

const MAX_CONTENT_ENCODINGS = 16;

const HEADER_STRIPPING_ALGO = 3;

const MAX_AMPLIFICATION = 64;

const COMPRESSION_TYPE = 0;

function stepOf({ compression }: ContentEncoding, inflate: Inflate): Inflate | null {
  if (compression?.algo === ZLIB_ALGO) return inflate;
  if (compression?.algo !== HEADER_STRIPPING_ALGO) return null;
  const stripped = compression.settings ?? new Uint8Array(0);
  return (stored, most) => {
    const length = stripped.length + stored.length;
    if (length > most) return Promise.reject(new Error());
    const whole = new Uint8Array(length);
    whole.set(stripped, 0);
    whole.set(stored, stripped.length);
    return Promise.resolve(whole);
  };
}

function encodingOf(window: Window, encodingEl: Element): ContentEncoding {
  let scope = FRAMES_SCOPE;
  let type = COMPRESSION_TYPE;
  let compression: ContentCompression = { algo: ZLIB_ALGO, settings: null };
  for (const field of E.children(window, encodingEl.body, encodingEl.size)) {
    const { id } = field;
    if (id === ID.contentEncoding.SCOPE) {
      scope = E.readUint(window, field);
    } else if (id === ID.contentEncoding.TYPE) {
      type = E.readUint(window, field);
    } else if (id === ID.contentEncoding.COMPRESSION) {
      compression = compressionOf(window, field);
    }
  }
  return { scope, compression: type === COMPRESSION_TYPE ? compression : null };
}

function compressionOf(window: Window, compressionEl: Element): ContentCompression {
  let algo = ZLIB_ALGO;
  let settings: Uint8Array | null = null;
  for (const field of E.children(window, compressionEl.body, compressionEl.size)) {
    if (field.id === ID.contentEncoding.COMP_ALGO) {
      algo = E.readUint(window, field);
    } else if (field.id === ID.contentEncoding.COMP_SETTINGS) {
      settings = E.readBytes(window, field.body, field.size);
    }
  }
  return { algo, settings };
}
