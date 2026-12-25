# mkvpeek

[![npm](https://img.shields.io/npm/v/mkvpeek)](https://www.npmjs.com/package/mkvpeek)
[![demo](https://img.shields.io/badge/demo-try_it_in_your_browser-2ea44f)](https://atelier.6lvk.ro/mkvpeek/demo/)

Pure JavaScript Matroska reader: list MKV tracks and extract subtitles from MKV/WebM files in Node.js and the browser, reading a fraction of the file.

```text
Measured on files of 200 MB to 16 GB on a local NVMe drive, out of the page cache

median (min–max)                                     read                   time
ffprobe -show_streams video.mkv                      0.4% (0.003–6%)        24 ms (18–79 ms)
peekTracks("video.mkv")                              0.03% (0.0008–0.2%)    0.5 ms (0.3–2.2 ms)

ffmpeg -i video.mkv -map 0:s:0 -c:s copy out.ass     100% (99–100%)         188 ms (93 ms–4.5 s)
subtitleFile(firstSubtitle, frames)                  0.1% (0.007–9%)        12 ms (2.5–497 ms)
```

mkvpeek is timed inside a running Node process, from the open to the first subtitle track written out; the two tools, from spawn to exit.

## When to use it

- You want the track list and the container info without an external demuxer
- You need to read a container in the browser with no WASM dependency
- The container sits on a server that allows Range requests
- You want a subtitle track, quickly and with fewer reads (or less transfer)

## Install

```sh
npm install mkvpeek
```

Node 22.13 or later, TypeScript 5.0 or later for its types, no other dependencies.
In the browser, `mkvpeek/browser` is the same reader minus file paths.

| Reads                        | Chrome, Edge | Firefox | Safari |
| ---------------------------- | ------------ | ------- | ------ |
| bytes or a `File`            | 98           | 97      | 15.4   |
| a URL                        | 126          | 126     | 18     |
| a track compressed with zlib | 98           | 113     | 16.4   |

## Usage

```ts
import { peekTracks } from "mkvpeek";

// A file path (Node only), a URL whose server allows Range requests, a File, or bytes
const { tracks, info } = await peekTracks("video.mkv");
```

```ts
import { openContainer, RefusalError, subtitleFiles } from "mkvpeek";

try {
  await using container = await openContainer("video.mkv");
  for (const { track, format, bytes } of await subtitleFiles(container)) use(track, format, bytes);
} catch (error) {
  if (!(error instanceof RefusalError)) throw error;
  // error.code says why
}
```

Node 22 runs `await using` only through a compiler such as TypeScript or esbuild.
In plain JavaScript there, close the container in a `finally`.

```ts
const container = await openContainer("video.mkv");
try {
  for (const { track, format, bytes } of await subtitleFiles(container)) use(track, format, bytes);
} finally {
  await container.close();
}
```

To write a track out as its frames come, use `subtitleStream`, or `subtitleStreams` for several tracks from one read. A SubStation track is written in its script's order, as ffmpeg writes it, so a line that comes late holds back the lines after it.

Request options such as headers go through `urlSource`.

```ts
import { peekTracks, urlSource } from "mkvpeek";

const source = await urlSource(url, { headers });
const { tracks } = await peekTracks(source);
```

## Constraints

- Frames are read from subtitle tracks only.
- Of the encodings a track's frames can be stored in, it undoes `zlib` and `header stripping`, and refuses any other.
- A server has to answer a Range request with 206.
- On a high-latency link the cluster-by-cluster `walk` loses its speed to round trips; downloading the file once and passing the bytes can be faster.

This reads fewer containers than the external tools, so where one is available, read by `index` and hand refused files to it.
A refusal can follow frames already handed over, so drop what was made of them before handing the file on.

```ts
import { openContainer, worthFallback } from "mkvpeek";

try {
  await using container = await openContainer(path);
  const subtitles = container.tracks.filter((track) => track.type === "subtitle");
  for await (const frame of container.frames(subtitles, { via: "index" })) use(frame);
} catch (error) {
  if (!worthFallback(error)) throw error;
  drop();
  await demux(path);
}
```

## Compared with FFmpeg

Output is verified against ffprobe and ffmpeg, and differs from theirs only by these rules.

- **What the file states comes out as stated.** A value it leaves out is the spec's default, or `null` where the spec has none, never one taken from a later frame the way ffmpeg may fill a missing duration; a frame ffmpeg cannot parse, such as a WebVTT block it cannot split, is kept whole.
- **Time counts from the first cluster in a file with a video, audio or complex track,** where ffmpeg counts from the earliest packet of any stream, so every timestamp can differ from ffmpeg's by that gap. Other files keep the times they store, as ffmpeg does.
- **By default the index trusts the file's `Cues`,** reading only what they point at. A short list then hides frames and a wrong `CueTime` misdates them; `strict` trusts neither.

Anything else a served read distorts or loses, in a file a muxer wrote or that a cut or a hole of zeros left, is a bug.

## License

MIT
