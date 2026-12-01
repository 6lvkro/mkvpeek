import type { AsyncDisposal } from "../disposal.ts";
import type { Frame, FrameOptions } from "../frames/contract.ts";
import type { Abortable, Attachment, ContainerInfo, Track } from "../vocabulary.ts";

/** A structured clone of a container keeps only the listing. */
export interface Container extends AsyncDisposal {
  // Restated here so that a hover shows these two as members of Container.
  readonly tracks: Track[];
  readonly info: ContainerInfo;
  /** Reads on the first call, and returns what it read on later calls. */
  attachments(options?: Abortable): Promise<Attachment[]>;
  /**
   * True for a subtitle track whose stored encoding this reader can undo.
   *
   * Throws a `TypeError` for a track whose values match no track listed at the open.
   */
  readable(track: Track): boolean;
  /**
   * Reads the frames of the given tracks in one plan, in file order.
   *
   * A track that is not {@linkcode readable} is refused before any byte is read.
   * An unknown track throws a `TypeError`, as in {@linkcode readable}.
   */
  frames(tracks: readonly Track[], options?: FrameOptions): AsyncIterableIterator<Frame>;
  /** Ends any read in progress as `cancelled`, and closes what was opened with the container. */
  close(): Promise<void>;
}

export interface Listing {
  readonly tracks: Track[];
  readonly info: ContainerInfo;
}
