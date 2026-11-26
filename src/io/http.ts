import { RefusalError } from "../vocabulary.js";
import { abortReason, givenSignal, linkedSignal } from "./abort.js";
import { available, type ByteRange, HEAD_BYTES, lend, type Source } from "./source.js";

export interface UrlOptions {
  /**
   * Sent with every request but for Host, Range and Accept-Encoding, which the transport owns;
   * the call throws a TypeError for a header that `Headers` refuses.
   * A redirect to another origin drops Authorization, Cookie and Proxy-Authorization, as fetch does.
   */
  headers?: Readonly<Record<string, string>>;
  /**
   * The client every request goes through, for a host that needs HTTP/2, a proxy or a pinned certificate.
   *
   * It is handed the URL as the string given.
   *
   * @defaultValue globalThis.fetch
   */
  fetch?: typeof globalThis.fetch;
  /**
   * How many milliseconds the source may deliver nothing before the read is refused;
   * 0 means no limit, and the call throws a RangeError for anything but a finite number from 0 up.
   * A read that goes quiet where a redirect led is tried once more from the start, so either wait can double.
   *
   * @defaultValue no limit (a read waits until the call's `signal` cuts it, and Node's fetch gives up after 300 seconds of nothing)
   */
  stallMs?: number;
}

export const namesAuthority = (target: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(target);

/**
 * An HTTP source over `fetch`, which refuses a target as `invalid-target` when it is not a URL,
 * carries credentials, or is not http(s).
 *
 * A server that answers a Range request with anything but 206 fails the read as `source-failed`;
 * an answer that the file is empty is `not-matroska`.
 */
export async function urlSource(url: string, options: UrlOptions = {}): Promise<Source> {
  const admitted = admittedUrl(url);
  const named = withoutSecrets(admitted);
  const send = options.fetch ?? globalThis.fetch;
  const given: Record<string, string> = {};
  new Headers(options.headers).forEach((value, name) => {
    given[name] = value;
  });
  const headers = withoutHeaders(given, TRANSPORT_OWNED_HEADERS);
  const start: Hop = { url: admitted, headers };
  const { stallMs: asked } = options;
  if (asked !== undefined && !(Number.isFinite(asked) && asked >= 0)) {
    throw new RangeError(
      `stallMs ${String(asked)} is not a finite number of milliseconds, 0 or above`,
    );
  }
  const stallMs = asked === 0 ? undefined : asked;
  // Chrome queues concurrent Range requests to one URL behind its cache entry unless they skip the cache.
  // On Node, which has no cache, the mode would only add Cache-Control and Pragma to each request.
  const pastCache = BROWSER_SCOPES.some((scope) => scope in globalThis)
    ? { cache: "no-store" as const }
    : {};
  // Skipping hops would hand a caller's fetch a URL other than the string given,
  // so then where a redirect led is not remembered.
  let landing: Hop | null = null;
  let head: { total: number; bytes: Uint8Array } | null = null;

  const acceptedTotal = (response: Response, from: number): number => {
    if (response.status !== 206) {
      // On an empty file, nginx, Apache and lighttpd answer 200 and a length of 0, and the standard says 416 and `*/0`.
      if (response.status === 200 && response.headers.get("content-length") === "0") return 0;
      const unsatisfied = response.headers.get("content-range") ?? "";
      if (response.status === 416 && /^bytes\s+\*\/0\s*$/.test(unsatisfied)) return 0;
      throw new Error(
        `${named} answered HTTP ${String(response.status)} to a Range request; this reader needs a server that serves ranges`,
      );
    }
    const encoding = response.headers.get("content-encoding");
    if (encoding !== null && encoding.trim().toLowerCase() !== "identity") {
      const refused = new Error(
        `${named} answered a range in another encoding, and this reader asked for identity`,
      );
      throw Object.assign(refused, { encoding });
    }
    const stated = response.headers.get("content-range") ?? "";
    const contentRange = /^bytes\s+(\d+)-\d+\/(\d+)\s*$/.exec(stated);
    if (contentRange === null) {
      throw new Error(`${named} did not state a total length in Content-Range`);
    }
    const answered = Number(contentRange[1]);
    if (answered !== from) {
      throw new Error(
        `${named} answered a range from ${String(answered)} for one asked from ${String(from)}; this reader needs the bytes it asked for`,
      );
    }
    return Number(contentRange[2]);
  };

  const request = async <T>(
    hop: Hop,
    range: string,
    caller: AbortSignal | undefined,
    take: Take<T>,
  ) => {
    const dog = watchdog(named, stallMs, caller);
    try {
      const sent = new Headers(hop.headers);
      sent.set("Range", range);
      const init = {
        headers: sent,
        ...pastCache,
        ...(dog.signal === undefined ? {} : { signal: dog.signal }),
      };
      const target = hop === start ? url : hop.url.href;
      const response = await send(target, init);
      const reader = response.body?.getReader();
      try {
        const answer = await take(response, reader, dog);
        const reached = response.redirected ? URL.parse(response.url) : null;
        if (hop === start && options.fetch === undefined && reached !== null) {
          landing = fetchLanding(start, reached);
        }
        return answer;
      } finally {
        await reader?.cancel().catch(() => {});
        // Node's fetch still holds the socket in the tick that hands over the body's last piece,
        // so this waits a turn for the next request to reuse that socket.
        if (nextTurn !== undefined) await new Promise((resume) => nextTurn(resume));
      }
    } finally {
      dog.off();
    }
  };

  /**
   * Where the remembered hop fails for any reason but the caller's signal,
   * it is forgotten and the hops are followed once more from the start.
   */
  const viaLanding = async <T>(ask: (hop: Hop) => Promise<T>, caller: AbortSignal | undefined) => {
    const tried = landing;
    if (tried === null) return ask(start);
    try {
      return await ask(tried);
    } catch (error) {
      if (abortReason(caller) !== null) throw error;
      if (landing === tried) {
        landing = null;
      }
      return ask(start);
    }
  };

  const exchange = (
    from: number,
    to: number,
    into: Uint8Array,
    caller: AbortSignal | undefined,
  ) => {
    const range = `bytes=${String(from)}-${String(to)}`;
    const take: Take<{ landed: number; total: number }> = async (response, reader, dog) => {
      const total = acceptedTotal(response, from);
      if (total === 0) return { landed: 0, total };
      const landed = await bodyInto(named, reader, into, dog);
      return { landed, total };
    };
    return viaLanding((hop) => request(hop, range, caller, take), caller);
  };

  const headFor = async (caller: AbortSignal | undefined) => {
    if (head !== null) return head;
    const into = new Uint8Array(HEAD_BYTES);
    const { landed, total } = await exchange(0, HEAD_BYTES - 1, into, caller);
    const kept = Math.min(landed, total);
    const bytes = into.subarray(0, kept);
    head = { total, bytes };
    return head;
  };

  const overRanges = async (
    at: number,
    bounded: number,
    into: Uint8Array | null,
    caller: AbortSignal | undefined,
  ) => {
    const out = into ?? new Uint8Array(bounded);
    let written = 0;
    for (let rounds = 1; written < bounded; rounds += 1) {
      if (rounds > MAX_RESPONSES_PER_READ) {
        throw new Error(
          `${named} dribbled ${String(written)} bytes over ${String(MAX_RESPONSES_PER_READ)} responses for one read; this reader does not pay a request per byte`,
        );
      }
      const from = at + written;
      const room = out.subarray(written);
      const { landed } = await exchange(from, at + bounded - 1, room, caller);
      if (landed === 0) {
        throw new Error(`${named} answered a range from ${String(from)} with no bytes in it`);
      }
      written += landed;
    }
    return out.subarray(0, written);
  };

  const size = async (given?: AbortSignal) => (await headFor(givenSignal(given))).total;
  const read = async (at: number, length: number, into?: Uint8Array, given?: AbortSignal) => {
    const caller = givenSignal(given);
    const { total, bytes } = await headFor(caller);
    const bounded = available(at, length, total);
    const lent = lend(into, bounded);
    if (at + bounded <= bytes.length) {
      if (lent === null) return new Uint8Array(bytes.subarray(at, at + bounded));
      lent.set(bytes.subarray(at, at + bounded));
      return lent;
    }
    if (at < bytes.length) {
      const fromHead = bytes.length - at;
      const out = lent ?? new Uint8Array(bounded);
      out.set(bytes.subarray(at, bytes.length));
      const room = out.subarray(fromHead);
      const tail = await overRanges(bytes.length, bounded - fromHead, room, caller);
      return out.subarray(0, fromHead + tail.length);
    }
    return overRanges(at, bounded, lent, caller);
  };

  let multi: "unknown" | "served" | "refused" = "unknown";
  let probing: Promise<unknown> | null = null;

  const multiRange = async (ranges: readonly ByteRange[], caller: AbortSignal | undefined) => {
    const { total, bytes } = await headFor(caller);
    const wanted = ranges.map(({ at, length }) => ({ at, length: available(at, length, total) }));
    const asked = wanted.filter(({ at, length }) => length > 0 && at + length > bytes.length);
    if (asked.length < 2) {
      const readOne = ({ at, length }: ByteRange) => read(at, length, undefined, caller);
      const reading = wanted.map(readOne);
      return Promise.all(reading);
    }
    const spelt = asked.map(({ at, length }) => `${String(at)}-${String(at + length - 1)}`);
    const range = `bytes=${spelt.join(",")}`;
    const room = (sum: number, { length }: ByteRange) => sum + length + PART_HEAD_ROOM;
    const limit = asked.reduce(room, PART_HEAD_ROOM);
    const take: Take<Uint8Array[] | null> = async (response, reader, dog) => {
      // Unless it is what a server refusing several ranges answers (the whole, a part, a refusal),
      // the landing may be stale, so this throws as a single range does, to follow from the start.
      if (!MULTI_RANGE_STANCES.has(response.status)) {
        const status = String(response.status);
        throw new Error(`${named} answered HTTP ${status} to a request for several ranges`);
      }
      const stated = response.headers.get("content-type");
      const boundary = response.status === 206 ? boundaryOf(stated) : null;
      if (boundary === null) return null;
      const body = await multipartBody(named, reader, limit, dog);
      if (body === null) return null;
      const parts = partsOf(body, boundary);
      const answers = wanted.map((range) => partOf(parts, bytes, range));
      return answers.every((answer) => answer !== null) ? (answers as Uint8Array[]) : null;
    };
    return viaLanding((hop) => request(hop, range, caller, take), caller);
  };

  const readRanges = async (ranges: readonly ByteRange[], given?: AbortSignal) => {
    const caller = givenSignal(given);
    if (multi === "unknown" && probing !== null) await probing.catch(() => {});
    if (multi === "refused") return null;
    const asking = multiRange(ranges, caller);
    if (multi === "unknown") {
      probing = asking;
    }
    try {
      const answers = await asking;
      multi = answers === null ? "refused" : "served";
      return answers;
    } catch (error) {
      if (abortReason(caller) !== null) throw error;
      multi = "refused";
      return null;
    }
  };

  return { size, read, readRanges, trip: "remote" };
}

export function isHttpUrl(target: string): boolean {
  const parsed = URL.parse(target);
  return parsed !== null && speaksHttp(parsed);
}

interface Hop {
  url: URL;
  headers: Readonly<Record<string, string>>;
}

type Take<T> = (response: Response, reader: BodyReader | undefined, dog: Watchdog) => Promise<T>;

type BodyReader = ReadableStreamDefaultReader<Uint8Array>;

interface Watchdog {
  signal: AbortSignal | undefined;
  alive: () => void;
  off: () => void;
}

interface Part {
  from: number;
  bytes: Uint8Array;
}

const MAX_RESPONSES_PER_READ = 64;

const IDLE_CHUNK_LIMIT = 1000;

/**
 * The room per part for its delimiter and its Content-Type and Content-Range headers,
 * which in practice take some hundred bytes.
 */
const PART_HEAD_ROOM = 1024;

const MULTI_RANGE_STANCES: ReadonlySet<number> = new Set([200, 206, 416]);

const CROSS_ORIGIN_STRIPPED_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
]);

const TRANSPORT_OWNED_HEADERS: ReadonlySet<string> = new Set(["host", "range", "accept-encoding"]);

const BROWSER_SCOPES = ["document", "DedicatedWorkerGlobalScope", "SharedWorkerGlobalScope"];

const LONGEST_TIMEOUT_MS = 2 ** 31 - 1;

const ENCODED_ASCII = new TextEncoder();

const ASCII = new TextDecoder("latin1");

const HEAD_END = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);

const { setImmediate: nextTurn } = globalThis as {
  setImmediate?: (callback: (value: unknown) => void) => unknown;
};

const withoutSecrets = (url: URL): string => `${url.protocol}//${url.host}`;

function admittedUrl(url: string): URL {
  const parsed = URL.parse(url);
  if (parsed === null) throw inadmissible("the target is not a URL");
  const shown = withoutSecrets(parsed);
  if (parsed.username !== "" || parsed.password !== "") {
    throw inadmissible(
      `${shown} carries credentials in its URL, and this reader takes them as headers`,
    );
  }
  if (!speaksHttp(parsed)) {
    throw inadmissible(`the target names ${parsed.protocol}, and this reader speaks http(s)`);
  }
  return parsed;
}

function inadmissible(why: string): RefusalError {
  const cause = new Error(why);
  return new RefusalError("invalid-target", { cause });
}

/**
 * The hop to send straight to where fetch landed, without the credentials if the origin changed, as fetch does.
 *
 * fetch shows no hop between, so a credentialed request that lands back on the start's origin has no hop to make again.
 */
function fetchLanding(from: Hop, landed: URL): Hop | null {
  if (landed.origin !== from.url.origin) {
    const headers = withoutHeaders(from.headers, CROSS_ORIGIN_STRIPPED_HEADERS);
    return { url: landed, headers };
  }
  const names = Object.keys(from.headers).map((name) => name.toLowerCase());
  const credentialed = names.some((name) => CROSS_ORIGIN_STRIPPED_HEADERS.has(name));
  return credentialed ? null : { url: landed, headers: from.headers };
}

function withoutHeaders(
  headers: Readonly<Record<string, string>>,
  names: ReadonlySet<string>,
): Record<string, string> {
  const kept = Object.entries(headers).filter(([name]) => !names.has(name.toLowerCase()));
  return Object.fromEntries(kept);
}

async function bodyInto(
  named: string,
  reader: BodyReader | undefined,
  into: Uint8Array,
  dog: Watchdog,
): Promise<number> {
  let written = 0;
  if (reader === undefined) return written;
  for await (const chunk of chunksOf(named, reader, dog)) {
    const room = into.length - written;
    if (room <= 0) return written;
    const kept = Math.min(chunk.length, room);
    const taken = chunk.subarray(0, kept);
    into.set(taken, written);
    written += kept;
  }
  return written;
}

async function multipartBody(
  named: string,
  reader: BodyReader | undefined,
  limit: number,
  dog: Watchdog,
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader !== undefined) {
    for await (const chunk of chunksOf(named, reader, dog)) {
      size += chunk.length;
      if (size > limit) return null;
      chunks.push(chunk);
    }
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.length;
  }
  return body;
}

async function* chunksOf(
  named: string,
  reader: BodyReader,
  dog: Watchdog,
): AsyncGenerator<Uint8Array> {
  let idle = 0;
  for (;;) {
    const next = await reader.read().catch((error: unknown) => {
      const cut = new Error(`${named} stopped sending mid-body (${String(error)})`);
      throw abortReason(dog.signal) ?? cut;
    });
    if (next.done) return;
    const chunk = next.value;
    if (chunk.length === 0) {
      idle += 1;
      if (idle > IDLE_CHUNK_LIMIT) {
        throw new Error(`${named} sent ${String(idle)} empty chunks in a row and no bytes`);
      }
      continue;
    }
    idle = 0;
    dog.alive();
    yield chunk;
  }
}

function watchdog(
  url: string,
  stallMs: number | undefined,
  caller: AbortSignal | undefined,
): Watchdog {
  if (stallMs === undefined && caller === undefined) {
    return { signal: undefined, alive: () => {}, off: () => {} };
  }
  const link = linkedSignal(caller);
  if (stallMs === undefined) return { signal: link.signal, alive: () => {}, off: link.unlink };
  const delay = Math.min(stallMs, LONGEST_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(timer);
    const stall = () => {
      const silent = new Error(`${url} sent nothing for ${String(stallMs)}ms`);
      link.abort(silent);
    };
    timer = setTimeout(stall, delay);
  };
  alive();
  const off = () => {
    clearTimeout(timer);
    link.unlink();
  };
  return { signal: link.signal, alive, off };
}

function boundaryOf(contentType: string | null): string | null {
  const stated = /^\s*multipart\/byteranges\s*;.*\bboundary=(?:"([^"]+)"|([^\s;]+))/i.exec(
    contentType ?? "",
  );
  return stated === null ? null : (stated[1] ?? stated[2] ?? null);
}

function partsOf(body: Uint8Array, boundary: string): Part[] {
  const marker = `--${boundary}`;
  const delimiter = ENCODED_ASCII.encode(marker);
  const parts: Part[] = [];
  let at = indexOfBytes(body, delimiter, 0);
  while (at >= 0) {
    const headAt = at + delimiter.length;
    const headEnd = indexOfBytes(body, HEAD_END, headAt);
    if (headEnd < 0) break;
    const stated = body.subarray(headAt, headEnd);
    const head = ASCII.decode(stated);
    const range = /content-range:\s*bytes\s+(\d+)-(\d+)\//i.exec(head);
    if (range === null) break;
    const from = Number(range[1]);
    const bodyAt = headEnd + HEAD_END.length;
    const bodyEnd = bodyAt + Number(range[2]) - from + 1;
    // The test is negated, so NaN stops here too.
    // A backward range pointing before the part would seek the delimiter at the same place again.
    if (!(bodyEnd > bodyAt && bodyEnd <= body.length)) break;
    const bytes = body.subarray(bodyAt, bodyEnd);
    parts.push({ from, bytes });
    at = indexOfBytes(body, delimiter, bodyEnd);
  }
  return parts;
}

function partOf(
  parts: readonly Part[],
  head: Uint8Array,
  { at, length }: ByteRange,
): Uint8Array | null {
  if (at + length <= head.length) return head.slice(at, at + length);
  const part = parts.find(({ from, bytes }) => from <= at && from + bytes.length >= at + length);
  return part === undefined ? null : part.bytes.subarray(at - part.from, at - part.from + length);
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0] as number;
  let at = hay.indexOf(first, from);
  while (at >= 0 && at + needle.length <= hay.length) {
    let k = 1;
    while (k < needle.length && hay[at + k] === needle[k]) {
      k += 1;
    }
    if (k === needle.length) return at;
    const after = at + 1;
    at = hay.indexOf(first, after);
  }
  return -1;
}

function speaksHttp(parsed: URL): boolean {
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}
