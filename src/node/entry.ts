import type { Container, Listing } from "../container/contract.ts";
import { openWith, type Platform, peekWith } from "../container/open.ts";
import type { OpenedSource, Target } from "../container/target.ts";
import { isHttpUrl, namesAuthority, urlSource } from "../io/http.ts";
import type { Abortable } from "../vocabulary.ts";
import { fileSource } from "./file.ts";
import { inflateByZlib } from "./inflate.ts";

/**
 * Reads only the header and returns tracks of every type in one array.
 * Like {@linkcode openContainer}, it throws a refusal as a `RefusalError`.
 *
 * @example
 * const { tracks, info } = await peekTracks(path);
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
 * await using container = await openContainer(path);
 * const subtitles = container.tracks.filter((track) => track.type === "subtitle");
 * for await (const frame of container.frames(subtitles)) console.log(frame.trackIndex, frame.data.length);
 */
export function openContainer(target: Target, options?: Abortable): Promise<Container> {
  return openWith(PLATFORM, target, options);
}

const PLATFORM: Platform = { open: viaPath, inflate: inflateByZlib };

function viaPath(target: string): Promise<OpenedSource> {
  if (isHttpUrl(target) || namesAuthority(target)) return urlSource(target);
  return fileSource(target);
}
