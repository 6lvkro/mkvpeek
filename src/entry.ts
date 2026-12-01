import type { Container, Listing } from "./container/contract.ts";
import { openWith, type Platform, peekWith } from "./container/open.ts";
import { type Target, viaUrl } from "./container/target.ts";
import { inflateByStream } from "./io/inflate.ts";
import type { Abortable } from "./vocabulary.ts";

/**
 * Reads only the header and returns tracks of every type in one array.
 * Like {@linkcode openContainer}, it throws a refusal as a `RefusalError`.
 *
 * @example
 * // A URL whose server accepts Range requests
 * const { tracks } = await peekTracks(url);
 * const forced = tracks.filter((t) => t.type === "subtitle" && t.flags.forced);
 *
 * @example
 * // Bytes already in memory
 * const { tracks } = await peekTracks(bytes);
 *
 * @example
 * // For options the package cannot set in advance, open the source yourself and pass it in.
 * const source = await urlSource(url, { headers });
 * const { tracks } = await peekTracks(source);
 *
 * @example
 * // An uploaded File, without loading it into memory
 * const { tracks } = await peekTracks(blobSource(file));
 */
export function peekTracks(target: Target, options?: Abortable): Promise<Listing> {
  return peekWith(PLATFORM, target, options);
}

/**
 * Opens a container to read its tracks' frames.
 * The target stays open until {@linkcode Container.close|close}.
 *
 * Opening reads the header as {@linkcode peekTracks} does.
 * A refusal is thrown as a `RefusalError`.
 *
 * @example
 * await using container = await openContainer(url);
 * const subtitles = container.tracks.filter((track) => track.type === "subtitle");
 * for await (const frame of container.frames(subtitles)) console.log(frame.trackIndex, frame.startMs);
 */
export function openContainer(target: Target, options?: Abortable): Promise<Container> {
  return openWith(PLATFORM, target, options);
}

const PLATFORM: Platform = { open: viaUrl, inflate: inflateByStream };
