/**
 * The entry point that also takes file paths.
 *
 * The examples for URLs and bytes are in the browser entry's docs, under the same names.
 */

import type { Container, Listing } from "../container/contract.ts";
import { openWith, type Platform, peekWith } from "../container/open.ts";
import type { OpenedSource, Target } from "../container/target.ts";
import { isHttpUrl, namesAuthority, urlSource } from "../io/http.ts";
import type { Abortable } from "../vocabulary.ts";
import { fileSource } from "./file.ts";
import { inflateByZlib } from "./inflate.ts";

/**
 * Peeks at a container's track list.
 *
 * It reads only the header, answers every type of track in one array,
 * and throws a refusal as a `RefusalError`, as `openContainer` does.
 *
 * @example
 * const { tracks, info } = await peekTracks(path);
 */
export function peekTracks(target: Target, options?: Abortable): Promise<Listing> {
  return peekWith(PLATFORM, target, options);
}

/**
 * Opens a container for its tracks' frames, and keeps the target open until `close`.
 *
 * It reads what `peekTracks` reads, and throws a refusal at the open or at a read as a `RefusalError`.
 *
 * @example
 * await using container = await openContainer(path);
 * const subtitles = container.tracks.filter((track) => track.type === "subtitle");
 * for await (const frame of container.frames(subtitles)) console.log(frame.trackIndex, frame.data.length);
 */
export function openContainer(target: Target, options?: Abortable): Promise<Container> {
  return openWith(PLATFORM, target, options);
}

const PLATFORM: Platform = { open: viaPath, inflate: inflateByZlib };

/** Opens a string target as a path, or as a URL where it names one. */
function viaPath(target: string): Promise<OpenedSource> {
  if (isHttpUrl(target) || namesAuthority(target)) return urlSource(target);
  return fileSource(target);
}
