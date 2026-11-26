import type { Container } from "../container/contract.js";
import type { Frame, FrameBatch, FrameOptions } from "../frames/contract.js";
import { BATCH_READS } from "../frames/seam.js";
import type { Bytes, Track } from "../vocabulary.js";
import type { SubtitleFile, SubtitleFormat, SubtitlePiece } from "./contract.js";
import { type Assembler, Spool } from "./spool.js";
import { startSrt } from "./srt.js";
import { startSubstation, substationScript } from "./substation.js";
import { startSup } from "./sup.js";
import { startMatroskaVtt, startVtt } from "./vtt.js";

export interface SubtitleOptions extends FrameOptions {
  /**
   * The formats to write.
   *
   * An unknown one is a TypeError.
   *
   * @defaultValue the text ones, or every one when `tracks` is named
   */
  formats?: readonly SubtitleFormat[];
  /**
   * The tracks to choose from.
   *
   * A track the container does not list is a TypeError.
   *
   * @defaultValue every one `container.tracks` lists
   */
  tracks?: readonly Track[];
}

/**
 * The format `subtitleFile` writes a track in,
 * one of ASS, SSA, SubRip, WebVTT (WebM's or mkvmerge's `S_TEXT/WEBVTT`), or a PGS track's .sup.
 *
 * Null for any other track, such as VobSub, a codec it does not know,
 * or a SubStation track whose `codecPrivate` is null.
 */
export function subtitleFormat(track: Track): SubtitleFormat | null {
  return assemblyOf(track)?.format ?? null;
}

/**
 * Writes a track out as a file, from frames read for it that may hold other tracks' too.
 *
 * It answers null where `subtitleFormat` does.
 *
 * @example
 * const frames = await Array.fromAsync(container.frames([track]));
 * use(frames);
 * const sub = subtitleFile(track, frames);
 * if (sub !== null) use(track, sub.format, sub.bytes);
 */
export function subtitleFile(track: Track, frames: readonly Frame[]): SubtitleFile | null {
  const assembly = assemblyOf(track);
  if (assembly === null) return null;
  const draft = draftOf(track, assembly);
  const route = routed([draft]);
  for (const frame of frames) route(frame);
  draft.assembler.end?.();
  return pieceOf(draft);
}

export function writtenFormats(options: SubtitleOptions = {}): readonly SubtitleFormat[] {
  return options.formats ?? ((options.tracks ?? null) === null ? TEXT_FORMATS : FORMATS);
}

/**
 * Writes out every track of `tracks` whose format `formats` names and that `readable` answers true for, from one read.
 *
 * Where that read is refused, it throws the `RefusalError` and hands over no file.
 *
 * @example
 * for (const { track, format, bytes } of await subtitleFiles(container)) use(track, format, bytes);
 */
export async function subtitleFiles(
  container: Container,
  options: SubtitleOptions = {},
): Promise<SubtitleFile[]> {
  const files: SubtitleFile[] = [];
  // With no bound on a piece, the one piece each track ends with is its file.
  for await (const file of piecesOf(container, options, Infinity)) files.push(file);
  return files;
}

/**
 * Writes a track out as its frames come, for a file too large to hold whole.
 *
 * Null where `subtitleFormat` is.
 *
 * - It may hold a frame's bytes until the frames end, so the frame's buffer stays as given until then.
 * - The example's `walk` holds no Cues index, so streaming takes less memory.
 * - Where `frames` is refused, `bytes` throws the refusal after what it already handed over.
 *
 * @example
 * const sub = subtitleStream(track, container.frames([track], { via: "walk" }));
 * if (sub !== null) {
 *   await pipeline(sub.bytes, createWriteStream(`${track.index}.${sub.format}`));
 * }
 */
export function subtitleStream(
  track: Track,
  frames: AsyncIterable<Frame>,
): SubtitleFile<AsyncIterable<Bytes>> | null {
  const assembly = assemblyOf(track);
  if (assembly === null) return null;
  const draft = draftOf(track, assembly);
  return { track, format: draft.format, bytes: streamed(draft, frames) };
}

/**
 * Writes out the tracks `subtitleFiles` would, in pieces as `subtitleStream` does, from one read.
 *
 * A track's pieces come in order, between other tracks' pieces,
 * and a refusal can follow pieces already handed over.
 *
 * @example
 * for await (const { track, format, bytes } of subtitleStreams(container)) use(track, format, bytes);
 */
export function subtitleStreams(
  container: Container,
  options: SubtitleOptions = {},
): AsyncIterable<SubtitlePiece> {
  return piecesOf(container, options, PIECE_BYTES);
}

interface Chosen {
  track: Track;
  assembly: Assembly;
}

interface Assembly {
  format: SubtitleFormat;
  start: (out: Spool) => Assembler;
}

/** A track's file as its frames come. */
interface Draft {
  track: Track;
  format: SubtitleFormat;
  assembler: Assembler;
  out: Spool;
}

const TEXTUAL: Readonly<Record<SubtitleFormat, boolean>> = {
  ass: true,
  ssa: true,
  srt: true,
  vtt: true,
  sup: false,
};

const FORMATS = Object.keys(TEXTUAL) as readonly SubtitleFormat[];

const TEXT_FORMATS: readonly SubtitleFormat[] = FORMATS.filter((format) => TEXTUAL[format]);

/** What a stream gathers before it hands a piece on, as each piece costs its consumer a write. */
const PIECE_BYTES = 64 * 1024;

function piecesOf(
  container: Container,
  options: SubtitleOptions,
  pieceBytes: number,
): AsyncGenerator<SubtitlePiece> {
  const read = BATCH_READS.get(container);
  const draftFor = ({ track, assembly }: Chosen) => draftOf(track, assembly);
  const drafts = chosen(container, options).map(draftFor);
  const tracks = drafts.map(({ track }) => track);
  if (read !== undefined) {
    const { batches, cancelIfStopped } = read(tracks, options);
    return pieced(drafts, batches, pieceBytes, cancelIfStopped);
  }
  const frames = container.frames(tracks, options);
  const batches = oneByOne(frames);
  return pieced(drafts, batches, pieceBytes);
}

function chosen(container: Container, options: SubtitleOptions): Chosen[] {
  const named = formatsNamed(writtenFormats(options));
  const picked = new Map<number, Chosen>();
  for (const track of options.tracks ?? container.tracks) {
    // A track the container does not list throws its TypeError before any format filters it.
    if (!container.readable(track) || picked.has(track.index)) continue;
    const assembly = assemblyOf(track);
    if (assembly === null || !named.has(assembly.format)) continue;
    picked.set(track.index, { track, assembly });
  }
  return [...picked.values()];
}

function formatsNamed(formats: Iterable<SubtitleFormat>): ReadonlySet<SubtitleFormat> {
  const named = new Set(formats);
  for (const format of named) {
    if (!Object.hasOwn(TEXTUAL, format)) throw new TypeError(`unknown format ${String(format)}`);
  }
  return named;
}

function draftOf(track: Track, assembly: Assembly): Draft {
  const out = new Spool();
  const assembler = assembly.start(out);
  return { track, format: assembly.format, assembler, out };
}

function assemblyOf(track: Track): Assembly | null {
  switch (track.codecId) {
    case "S_TEXT/ASS":
    case "S_TEXT/SSA":
    case "S_SSA":
    case "S_ASS":
      return substationAssembly(track);
    case "S_TEXT/UTF8":
      return { format: "srt", start: startSrt };
    case "D_WEBVTT/SUBTITLES":
    case "D_WEBVTT/CAPTIONS":
      return { format: "vtt", start: startVtt };
    case "S_TEXT/WEBVTT":
      return { format: "vtt", start: (out) => startMatroskaVtt(track.codecPrivate, out) };
    case "S_HDMV/PGS":
      return { format: "sup", start: startSup };
    default:
      return null;
  }
}

function substationAssembly(track: Track): Assembly | null {
  const script = substationScript(track);
  if (script === null) return null;
  return { format: script.format, start: (out) => startSubstation(script, out) };
}

async function* streamed(draft: Draft, frames: AsyncIterable<Frame>): AsyncGenerator<Bytes> {
  const batches = oneByOne(frames);
  for await (const piece of pieced([draft], batches, PIECE_BYTES)) yield piece.bytes;
}

async function* pieced(
  drafts: readonly Draft[],
  batches: AsyncIterable<FrameBatch>,
  pieceBytes: number,
  cancelIfStopped?: () => void,
): AsyncGenerator<SubtitlePiece> {
  const route = routed(drafts);
  const handed = new Set<Draft>();
  for await (const { frames, lent } of batches) {
    for (const draft of drafts) {
      draft.out.lending = lent;
    }
    for (const frame of frames) {
      const draft = route(frame);
      if (draft === null || draft.out.waiting < pieceBytes) continue;
      handed.add(draft);
      yield pieceOf(draft);
      cancelIfStopped?.();
    }
  }
  for (const draft of drafts) {
    draft.assembler.end?.();
    // A track that handed over nothing still comes out as one empty piece.
    if (draft.out.waiting > 0 || !handed.has(draft)) {
      yield pieceOf(draft);
      cancelIfStopped?.();
    }
  }
}

async function* oneByOne(frames: AsyncIterable<Frame>): AsyncGenerator<FrameBatch> {
  for await (const frame of frames) yield { frames: [frame], lent: false };
}

function routed(drafts: readonly Draft[]): (frame: Frame) => Draft | null {
  const byIndex = new Map(drafts.map((draft) => [draft.track.index, draft]));
  return (frame) => {
    const draft = byIndex.get(frame.trackIndex) ?? null;
    if (draft !== null && frame.data.length > 0) draft.assembler.add(frame);
    return draft;
  };
}

function pieceOf(draft: Draft): SubtitlePiece {
  return { track: draft.track, format: draft.format, bytes: draft.out.drain() };
}
