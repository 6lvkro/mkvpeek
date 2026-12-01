import type { Frame } from "../frames/contract.ts";
import type { Bytes } from "../vocabulary.ts";
import { ENCODER } from "./text.ts";

/** An assembler writes the file's head as soon as it starts. */
export interface Assembler {
  add(frame: Frame): void;
  end?(): void;
}

/** Batches small writes, so a line does not get an array of its own. */
export class Spool {
  lending = false;
  #pieces: Uint8Array[] = [];
  #texts: string[] = [];
  #chunk = new Uint8Array(0);
  #from = 0;
  #at = 0;
  #waiting = 0;

  get chunk(): Uint8Array {
    return this.#chunk;
  }

  /** Counts text by its string length, not in bytes. */
  get waiting(): number {
    return this.#waiting;
  }

  /** Reserves room for `size` bytes in {@linkcode chunk} and returns where it starts. */
  reserve(size: number): number {
    this.#closeText();
    if (this.#chunk.length - this.#at < size) {
      this.#closeRun();
      this.#chunk = new Uint8Array(Math.max(CHUNK_BYTES, size));
      this.#from = 0;
      this.#at = 0;
    }
    const at = this.#at;
    this.#at += size;
    this.#waiting += size;
    return at;
  }

  write(text: string): void {
    this.#closeRun();
    this.#texts.push(text);
    this.#waiting += text.length;
  }

  put(piece: Uint8Array): void {
    if (this.lending) {
      const at = this.reserve(piece.length);
      this.#chunk.set(piece, at);
      return;
    }
    this.#closeText();
    this.#closeRun();
    this.#pieces.push(piece);
    this.#waiting += piece.length;
  }

  drain(): Bytes {
    this.#waiting = 0;
    this.#closeText();
    this.#closeRun();
    const pieces = this.#pieces;
    this.#pieces = [];
    this.#from = 0;
    this.#at = 0;
    const size = pieces.reduce((total, piece) => total + piece.length, 0);
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const piece of pieces) {
      bytes.set(piece, at);
      at += piece.length;
    }
    return bytes;
  }

  #closeText(): void {
    if (this.#texts.length === 0) return;
    this.#pieces.push(this.#encoded());
  }

  #encoded(): Bytes {
    const text = this.#texts.join("");
    this.#texts = [];
    return ENCODER.encode(text);
  }

  #closeRun(): void {
    if (this.#at === this.#from) return;
    this.#pieces.push(this.#chunk.subarray(this.#from, this.#at));
    this.#from = this.#at;
  }
}

const CHUNK_BYTES = 64 * 1024;
