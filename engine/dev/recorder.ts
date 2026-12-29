// Debug frame recorder: captures every frame the renderer presents and saves an animated PNG.
//
// Each frame is copied from the WebGL canvas on the renderer's "postrender" event, inside the same task
// as the draw, so it works without preserveDrawingBuffer. When a frame has several screen renders, the
// last one wins. The capture is lossless and holds every presented frame at its real delay, so a
// one-frame flicker shows up in the file the way it showed on screen. ffmpeg, browsers and most image
// viewers can play or step through APNG.
//
//   const rec = startRecording(app.renderer, { maxWidth: 960 });
//   ...
//   const blob = await rec.stop();     // or stopRecording()
//   downloadBlob(blob, "zoom.png");
//
// window.__yageRecord exposes { start, stop, active, stopBase64 } so a headless script can drive it.

type RendererLike = {
  /** The canvas the renderer presents (pixi's ICanvas; a real canvas in a browser). */
  view: { width: number; height: number };
  on(event: "postrender", fn: () => void): unknown;
  off(event: "postrender", fn: () => void): unknown;
  renderingToScreen?: boolean;
};

export type RecordOptions = {
  /** Frames are downscaled to at most this width (default 960). */
  maxWidth?: number;
  /** Recording stops by itself after this many frames (default 3600: a minute at 60 fps). */
  maxFrames?: number;
  /** Called once with the finished file when recording stops (from stop() or maxFrames). */
  onDone?: (blob: Blob) => void;
};

export type Recording = {
  readonly frames: number;
  readonly active: boolean;
  stop(): Promise<Blob>;
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

const crc32 = (parts: Uint8Array[]) => {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC_TABLE[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const u32 = (v: number) => new Uint8Array([(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const u16 = (v: number) => new Uint8Array([(v >>> 8) & 255, v & 255]);
const ascii = (s: string) => new Uint8Array([...s].map((ch) => ch.charCodeAt(0)));
const cat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, o), (o += p.length);
  return out;
};

/** One PNG chunk: length, type, data, CRC over type + data. */
const chunk = (type: string, ...data: Uint8Array[]): Uint8Array[] => {
  const t = ascii(type);
  return [u32(data.reduce((n, p) => n + p.length, 0)), t, ...data, u32(crc32([t, ...data]))];
};

const deflate = async (raw: Uint8Array): Promise<Uint8Array> => {
  const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

export type ApngFrame = { data: Uint8Array; delayMs: number };

/** Builds an APNG from zlib-compressed RGB scanlines (a filter byte per row), every frame full size. */
export const encodeApng = (width: number, height: number, frames: ApngFrame[]): Blob => {
  const parts: Uint8Array[] = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])];
  // 8-bit truecolour (RGB), deflate, adaptive filtering, no interlace.
  parts.push(...chunk("IHDR", u32(width), u32(height), new Uint8Array([8, 2, 0, 0, 0])));
  parts.push(...chunk("acTL", u32(frames.length), u32(0)));
  let seq = 0;
  frames.forEach((f, i) => {
    const delay = Math.max(1, Math.min(65535, Math.round(f.delayMs)));
    // fcTL: seq, w, h, x, y, delay num/den (ms), dispose NONE, blend SOURCE.
    parts.push(...chunk("fcTL", u32(seq++), u32(width), u32(height), u32(0), u32(0), u16(delay), u16(1000), new Uint8Array([0, 0])));
    if (i === 0) parts.push(...chunk("IDAT", f.data));
    else parts.push(...chunk("fdAT", u32(seq++), f.data));
  });
  parts.push(...chunk("IEND"));
  return new Blob(parts as BlobPart[], { type: "image/apng" });
};

/** Raw PNG scanlines (RGB, filter 2 "Up": each byte less the one above, about a fifth smaller deflated) from RGBA pixels. */
const scanlines = (rgba: Uint8ClampedArray, width: number, height: number) => {
  const stride = width * 3 + 1;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    let o = y * stride;
    out[o++] = 2;
    for (let x = 0, s = y * width * 4, u = s - width * 4; x < width; x++, s += 4, u += 4) {
      out[o++] = y ? rgba[s] - rgba[u] : rgba[s];
      out[o++] = y ? rgba[s + 1] - rgba[u + 1] : rgba[s + 1];
      out[o++] = y ? rgba[s + 2] - rgba[u + 2] : rgba[s + 2];
    }
  }
  return out;
};

let current: (Recording & { abort(): void }) | null = null;

export const isRecording = () => !!current?.active;

/** Starts capturing every frame presented by `renderer`. One recording at a time; a second start stops the first. */
export const startRecording = (renderer: RendererLike, options: RecordOptions = {}): Recording => {
  current?.abort();
  const maxWidth = options.maxWidth ?? 960, maxFrames = options.maxFrames ?? 3600;
  const view = renderer.view as unknown as HTMLCanvasElement;
  const scale = Math.min(1, maxWidth / view.width);
  const width = Math.max(1, Math.round(view.width * scale)), height = Math.max(1, Math.round(view.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = true;

  const frames: ApngFrame[] = [];
  const times: number[] = [];
  let chain: Promise<void> = Promise.resolve();
  let pending = false, pendingAt = 0, active = true, raf = 0;
  let finished: Promise<Blob> | null = null;

  // Copy the canvas while its drawing buffer is still valid (same task as the draw).
  const onPost = () => {
    if (!active || renderer.renderingToScreen === false) return;
    ctx.drawImage(view, 0, 0, width, height);
    pending = true;
    pendingAt = performance.now();
  };
  // Commit at most one frame per animation frame: the last screen render of the previous frame.
  const commit = () => {
    if (!active) return;
    raf = requestAnimationFrame(commit);
    if (!pending) return;
    pending = false;
    const raw = scanlines(ctx.getImageData(0, 0, width, height).data, width, height);
    const index = times.push(pendingAt) - 1;
    chain = chain.then(async () => {
      frames[index] = { data: await deflate(raw), delayMs: 0 };
    });
    if (times.length >= maxFrames) void rec.stop();
  };
  renderer.on("postrender", onPost);
  raf = requestAnimationFrame(commit);

  const detach = () => {
    active = false;
    cancelAnimationFrame(raf);
    renderer.off("postrender", onPost);
  };
  const rec = {
    get frames() { return times.length; },
    get active() { return active; },
    abort() { detach(); if (current === rec) current = null; },
    stop(): Promise<Blob> {
      if (finished) return finished;
      if (pending) commit();
      detach();
      if (current === rec) current = null;
      finished = chain.then(() => {
        for (let i = 0; i < frames.length; i++) frames[i].delayMs = i + 1 < times.length ? times[i + 1] - times[i] : 16;
        const blob = encodeApng(width, height, frames);
        options.onDone?.(blob);
        return blob;
      });
      return finished;
    },
  };
  current = rec;
  console.info("[yage-record] recording", { width, height, maxFrames });
  return rec;
};

/** Stops the active recording; resolves null when none is running. */
export const stopRecording = (): Promise<Blob | null> => (current ? current.stop() : Promise.resolve(null));

export const downloadBlob = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

/** A timestamped file name, e.g. "yage-2026-11-18T07-22-30.png". */
export const recordingName = (prefix = "yage") => `${prefix}-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.png`;

/**
 * Toggles recording on `renderer`: starts one, or stops the running one and downloads it.
 * Returns true when a recording was started.
 */
export const toggleRecording = (renderer: RendererLike, options: RecordOptions & { prefix?: string } = {}) => {
  if (current?.active) {
    void current.stop().then((blob) => {
      console.info("[yage-record] saved", { bytes: blob.size });
      downloadBlob(blob, recordingName(options.prefix));
    });
    return false;
  }
  startRecording(renderer, options);
  return true;
};

const toBase64 = async (blob: Blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

/** Puts start/stop on window.__yageRecord for headless scripts and the console. */
export const exposeRecorder = (renderer: () => RendererLike | null | undefined) => {
  (window as any).__yageRecord = {
    start: (options?: RecordOptions) => {
      const r = renderer();
      if (!r) throw new Error("no renderer");
      startRecording(r, options);
      return true;
    },
    stop: () => stopRecording(),
    stopBase64: async () => {
      const blob = await stopRecording();
      return blob ? toBase64(blob) : null;
    },
    active: () => isRecording(),
    frames: () => current?.frames ?? 0,
  };
};
