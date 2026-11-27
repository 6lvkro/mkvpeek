import type { Element, Window } from "../ebml.js";
import * as E from "../ebml.js";
import { heldOrRead } from "../io/windows.js";
import type { Attachment } from "../vocabulary.js";
import { type Located, probed, readsAs, readTopLevel } from "./chain.js";
import type { OpenedSegment } from "./header.js";
import { ID } from "./ids.js";

/** What each attached file states of itself, its bytes left where they are. */
export async function readAttachments(
  opened: OpenedSegment,
  signal: AbortSignal | undefined,
): Promise<Attachment[]> {
  const at = opened.offsets.get(ID.segment.ATTACHMENTS);
  if (at === undefined) return [];
  const window = await probed(opened, at, opened.head.fileSize, opened.head, signal);
  const attachmentsEl = readTopLevel(window, at, opened.segment);
  if (!readsAs(attachmentsEl, ID.segment.ATTACHMENTS)) return [];
  const attachments: Attachment[] = [];
  const visit: Visit = async (_at, fileEl, held) => {
    if (fileEl.id !== ID.attachment.FILE) return held;
    const file = await readAttachedFile(opened, fileEl, held, signal, attachmentsEl.next);
    if (file === null) return null;
    attachments.push(file.file);
    return file.window;
  };
  const last = await eachChildIn(opened, attachmentsEl, window, signal, visit);
  return last === null ? [] : attachments;
}

/**
 * Looks at one child and hands back the window the next child's head is read from.
 *
 * null fails the whole walk.
 */
type Visit = (at: number, field: Element, window: Window) => Promise<Window | null>;

/** The most an attached file's name, type, description or UID may take; a larger one is skipped. */
const MAX_ATTACHED_FIELD_BYTES = 4096;

/**
 * The runaway cap of an attachment walk.
 *
 * The list and the walk inside each file count apart, so the worst case is their product.
 */
const MAX_ATTACHMENT_CHILDREN = 4096;

async function readAttachedFile(
  located: Located,
  fileEl: Element,
  held: Window,
  signal: AbortSignal | undefined,
  reach: number,
): Promise<{ file: Attachment; window: Window } | null> {
  let fileName: string | null = null;
  let mimeType: string | null = null;
  let description: string | null = null;
  let at: number | null = null;
  let size = 0;
  let uid: string | null = null;
  const visit: Visit = async (fieldAt, field, held) => {
    if (field.id === ID.attachment.FILE_DATA) {
      at = field.body;
      size = field.size;
      return held;
    }
    if (field.next - fieldAt > MAX_ATTACHED_FIELD_BYTES) return held;
    const length = field.next - fieldAt;
    const window = await heldOrRead(located.source, fieldAt, length, held, signal);
    if (field.id === ID.attachment.FILE_NAME) {
      fileName = E.readUtf8(window, field);
    } else if (field.id === ID.attachment.FILE_MIME) {
      mimeType = E.readAscii(window, field);
    } else if (field.id === ID.attachment.FILE_DESCRIPTION) {
      description = E.readUtf8(window, field);
    } else if (field.id === ID.attachment.FILE_UID) {
      uid = E.readUid(window, field);
    }
    return window;
  };
  const last = await eachChildIn(located, fileEl, held, signal, visit, reach);
  if (last === null) return null;
  const file: Attachment = { fileName, mimeType, description, at, size, uid };
  return { file, window: last };
}

/**
 * Null past the bound.
 *
 * A child that cannot be read ends the walk, which returns its last window.
 */
async function eachChildIn(
  located: Located,
  parent: Element,
  held: Window,
  signal: AbortSignal | undefined,
  visit: Visit,
  /** How far a probe reads, letting the probe of an attachment's tail cover the next one's head. */
  reach = parent.next,
): Promise<Window | null> {
  const limit = Math.max(reach, parent.next);
  let window = held;
  let pos = parent.body;
  let children = 0;
  while (pos < parent.next) {
    children += 1;
    if (children > MAX_ATTACHMENT_CHILDREN) return null;
    window = await probed(located, pos, limit, window, signal);
    const field = E.readElement(window, pos);
    if (!E.decoded(field)) return window;
    const nextWindow = await visit(pos, field, window);
    if (nextWindow === null) return null;
    window = nextWindow;
    pos = field.next;
  }
  return window;
}
