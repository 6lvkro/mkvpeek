import type { Container } from "../container/contract.ts";
import type { Frame, FrameBatch, FrameOptions } from "../frames/contract.ts";
import { BATCH_READS } from "../frames/seam.ts";
import type { Bytes, Track } from "../vocabulary.ts";
import type { SubtitleFile, SubtitleFormat, SubtitlePiece } from "./contract.ts";
import { type Assembler, Spool } from "./spool.ts";
import { startSrt } from "./srt.ts";
import { startSubstation, substationScript } from "./substation.ts";
import { startSup } from "./sup.ts";
import { startMatroskaVtt, startVtt } from "./vtt.ts";

export interface SubtitleOptions extends FrameOptions {
  /**
   * Throws a TypeError for a format it does not know.
   *
   * @defaultValue the text formats, or every format when {@linkcode tracks} is given
   */
  formats?: readonly SubtitleFormat[];
  /**
   * Throws a TypeError for a track the container does not list.
   *
   * @defaultValue every track `container.tracks` lists
   */
  tracks?: readonly Track[];
}

/**
 * Returns the format {@linkcode subtitleFile} writes the track in.
 * Returns null for a codec it does not write, such as VobSub,
 * and for a SubStation track whose {@linkcode Track.codecPrivate|codecPrivate} is null.
 */
export function subtitleFormat(track: Track): SubtitleFormat | null {
  return assemblyOf(track)?.format ?? null;
}

/**
 * Writes the track as one file from frames already read. Frames of other tracks may be mixed in.
 * Returns null where {@linkcode subtitleFormat} returns null.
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
 * Writes the {@linkcode Container.readable|readable} tracks in `tracks` whose formats are in `formats`.
 * One read covers them all. If that read is refused, it throws the `RefusalError` and hands over no file.
 *
 * @example
 * for (const { track, format, bytes } of await subtitleFiles(container)) use(track, format, bytes);
 */
export async function subtitleFiles(
  container: Container,
  options: SubtitleOptions = {},
): Promise<SubtitleFile[]> {
  const files: SubtitleFile[] = [];
  // Pieces have no size cap here, so each track's single piece is the whole file.
  for await (const file of piecesOf(container, options, Infinity)) files.push(file);
  return files;
}

/**
 * Writes the track as its frames arrive. Returns null for the same tracks as {@linkcode subtitleFile}.
 *
 * - The stream may hold on to frame bytes until it ends, so do not change the frame buffers before then.
 * - The example's `walk` holds no Cues index, so it uses less memory.
 * - {@linkcode SubtitleFile.bytes|bytes} rethrows a refusal of `frames` after the pieces it already yielded.
 * - SubStation is written in ReadOrder, as ffmpeg does, so a late line holds back the lines after it.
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
 * Writes the tracks {@linkcode subtitleFiles} would, in pieces as {@linkcode subtitleStream} does.
 * All of them come from one read. Each track's pieces arrive in order, interleaved with other tracks' pieces.
 * A refusal can follow pieces already yielded.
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

/** The consumer makes one write per piece, so a stream gathers this much before it yields a piece. */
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
    // The TypeError for an unlisted track is thrown before tracks are filtered by format.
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
