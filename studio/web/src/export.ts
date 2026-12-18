// Clean video export of an attack plan playing step by step. Frames render
// off-screen at 4:3 (matching Clash's 21:15.75 isometric village aspect) with
// zero borders, watermarks, or chrome overlays—just the base and the plan.
import { S } from "./store";
import { Camera } from "./map/camera";
import { cam, playbackDuration, renderTo } from "./map/view";

const EXPORT_W = 1280;
const EXPORT_H = 960;

const VIDEO_MIMES = [
  "video/mp4;codecs=avc1.42E01E",
  "video/mp4;codecs=avc1",
  "video/mp4",
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
];


function frameCamera(w: number, h: number): Camera {
  const c = new Camera();
  c.w = w;
  c.h = h;
  c.dpr = 1;
  c.turn = cam.turn;
  c.step = cam.step;
  c.sceneOrigin = cam.sceneOrigin;
  c.inset = { t: 0, r: 0, b: 0, l: 0 };
  c.fit();
  // Slight zoom-out leaves breathing room for outer deployment-zone troops and arrows
  // while keeping scenery edge-to-edge with no black border bars.
  c.zoom = 0.92;
  c.sync();
  return c;
}

function drawFrame(canvas: HTMLCanvasElement, c: Camera, playT: number) {
  const g = canvas.getContext("2d")!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = "#07080a";
  g.fillRect(0, 0, canvas.width, canvas.height);
  renderTo(canvas, c, performance.now(), playT);
}

function createRecorder(stream: MediaStream, mimeType: string): MediaRecorder {
  try {
    return new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 5_000_000 });
  } catch {
    return new MediaRecorder(stream, { mimeType });
  }
}

export async function exportPlanVideo(
  onProgress: (p: number) => void,
  signal?: AbortSignal,
): Promise<{ blob: Blob; name: string }> {
  await document.fonts?.ready;
  const mime = VIDEO_MIMES.find((m) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m));
  const canvas = document.createElement("canvas");
  canvas.width = EXPORT_W;
  canvas.height = EXPORT_H;
  if (!mime || !canvas.captureStream) {
    throw new Error("This browser does not support video recording.");
  }

  const c = frameCamera(EXPORT_W, EXPORT_H);
  const base = (S().scan?.name || "plan").replace(/[^\w-]+/g, "-").toLowerCase();
  const duration = playbackDuration();
  const holdTail = 1.0;

  // Prime any lazily loaded troop/spell icons before recording begins.
  drawFrame(canvas, c, duration);
  await new Promise((r) => setTimeout(r, 300));
  if (signal?.aborted) throw new DOMException("Export cancelled", "AbortError");
  drawFrame(canvas, c, 0);

  const stream = canvas.captureStream(30);
  const rec = createRecorder(stream, mime);
  const chunks: Blob[] = [];
  rec.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  const stopped = new Promise<void>((resolve) => {
    rec.onstop = () => resolve();
  });

  rec.start(250);
  const start = performance.now();
  try {
    await new Promise<void>((resolve, reject) => {
      const tick = () => {
        if (signal?.aborted) {
          reject(new DOMException("Export cancelled", "AbortError"));
          return;
        }
        const t = (performance.now() - start) / 1000;
        drawFrame(canvas, c, Math.min(t, duration));
        onProgress(Math.min(1, t / (duration + holdTail)));
        if (t < duration + holdTail) requestAnimationFrame(tick);
        else resolve();
      };
      requestAnimationFrame(tick);
    });
  } catch (err) {
    if (rec.state !== "inactive") rec.stop();
    for (const track of stream.getTracks()) track.stop();
    throw err;
  }

  if (rec.state === "recording") {
    try { rec.requestData(); } catch { /* some WebKit builds ignore requestData */ }
    rec.stop();
  }
  await stopped;
  for (const track of stream.getTracks()) track.stop();

  const type = mime.split(";")[0] || "video/mp4";
  const blob = new Blob(chunks, { type });
  if (blob.size === 0) {
    throw new Error("Recorded video was empty. Please try again.");
  }
  return { blob, name: `${base}-plan.${type === "video/mp4" ? "mp4" : "webm"}` };
}

export async function saveVideoBlob(blob: Blob, name: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function shareVideoBlob(blob: Blob, name: string): Promise<void> {

  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: "Attack plan" });
      return;
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
    }
  }
  await saveVideoBlob(blob, name);
}
