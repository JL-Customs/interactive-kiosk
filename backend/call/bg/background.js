// ─────────────────────────────────────────────────────────────
// Replaces what's behind the expert with a solid colour, on their own device.
// Works on phones and computers: MediaPipe finds the person in a small copy of
// each frame, and a canvas paints the colour everywhere else.
//
// vision.js, loader.js, vision.wasm.gz: @mediapipe/tasks-vision 1.5.0
// person.tflite: Google's MediaPipe selfie segmentation model
// ─────────────────────────────────────────────────────────────
const COLOR = '#1f4fa8';
const MAX_SIDE = 960;   // sent video, longest side
const MASK_SIDE = 256;  // copy used to find the person
const MIN_FPS = 8;      // below this for two checks in a row, give up
const CHECK_MS = 3000;

const at = (file) => new URL(file, import.meta.url).href;

let loading = null;
function load() {
  loading ||= (async () => {
    const { ImageSegmenter } = await import(at('vision.js'));
    return ImageSegmenter.createFromOptions(
      { wasmLoaderPath: at('loader.js'), wasmBinaryPath: at('vision.wasm') },
      {
        baseOptions: { modelAssetPath: at('person.tflite'), delegate: 'CPU' }, // steadier than GPU on iPhones
        runningMode: 'VIDEO',
        outputConfidenceMasks: true,
        outputCategoryMask: false,
        canvas: document.createElement('canvas'),
      },
    );
  })();
  loading.catch(() => { loading = null; }); // allow another try
  return loading;
}

export function createBackground({ onSlow }) {
  const video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, autoplay: true });
  // iPhones stop decoding a video that isn't on the page.
  video.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none';
  const canvas = document.createElement('canvas');
  const small = document.createElement('canvas');
  const mask = document.createElement('canvas');
  const out = canvas.getContext('2d');
  const smallCtx = small.getContext('2d', { willReadFrequently: true });
  const maskCtx = mask.getContext('2d');

  let segmenter = null;
  let raw = null;
  let track = null;
  let on = false;
  let run = 0;
  let clock = 0;
  let previous = null;
  let pixels = null;
  let frames = 0;
  let since = 0;
  let slowChecks = 0;
  let painted = 0;
  let person = 0; // share of the last frame taken up by the person

  function resize() {
    const { videoWidth: w, videoHeight: h } = video;
    const scale = Math.min(1, MAX_SIDE / Math.max(w, h));
    const width = Math.round((w * scale) / 2) * 2;
    const height = Math.round((h * scale) / 2) * 2;
    if (canvas.width === width && canvas.height === height) return;
    canvas.width = width;
    canvas.height = height;
    const fit = MASK_SIDE / Math.max(w, h);
    small.width = Math.round(w * fit);
    small.height = Math.round(h * fit);
    previous = null;
  }

  function updateMask(confidence, width, height) {
    if (!previous || previous.length !== confidence.length) {
      previous = new Float32Array(confidence);
      mask.width = width;
      mask.height = height;
      pixels = maskCtx.createImageData(width, height);
    }
    let total = 0;
    for (let i = 0; i < confidence.length; i++) {
      const p = previous[i] * 0.35 + confidence[i] * 0.65; // less flicker
      previous[i] = p;
      total += p;
      const t = Math.min(1, Math.max(0, (p - 0.35) / 0.4));
      pixels.data[i * 4 + 3] = t * t * (3 - 2 * t) * 255;  // soft edge
    }
    person = total / confidence.length;
    maskCtx.putImageData(pixels, 0, 0);
  }

  function paint() {
    if (!video.videoWidth) return;
    resize();
    const { width, height } = canvas;
    if (!on || !segmenter) {
      out.globalCompositeOperation = 'copy';
      out.drawImage(video, 0, 0, width, height);
      return;
    }
    smallCtx.drawImage(video, 0, 0, small.width, small.height);
    clock = Math.max(clock + 1, performance.now()); // must always increase
    segmenter.segmentForVideo(small, clock, (result) => {
      const m = result.confidenceMasks[result.confidenceMasks.length - 1];
      updateMask(m.getAsFloat32Array(), m.width, m.height);
    });
    out.globalCompositeOperation = 'copy';
    out.drawImage(mask, 0, 0, width, height);
    out.globalCompositeOperation = 'source-in';
    out.drawImage(video, 0, 0, width, height);
    out.globalCompositeOperation = 'destination-over';
    out.fillStyle = COLOR;
    out.fillRect(0, 0, width, height);
  }

  function resetSpeed() { frames = 0; since = performance.now(); slowChecks = 0; }

  function checkSpeed() {
    const now = performance.now();
    if (!on || document.hidden) return resetSpeed();
    frames += 1;
    if (now - since < CHECK_MS) return;
    slowChecks = (frames * 1000) / (now - since) < MIN_FPS ? slowChecks + 1 : 0;
    frames = 0;
    since = now;
    if (slowChecks >= 2) { on = false; onSlow(); }
  }

  function loop(id) {
    if (id !== run) return;
    try {
      paint();
      painted += 1;
      checkSpeed();
    } catch (err) {
      console.error('Background:', err);
      if (on) { on = false; onSlow(); }
    }
    // A plain timer: phones don't reliably report new frames for a hidden video.
    setTimeout(loop, 40, id);
  }

  return {
    load,
    get active() { return Boolean(track); },
    get track() { return track; },
    get on() { return on; },
    status() {
      return `${painted} frames, ${Math.round(person * 100)}% person, ${canvas.width}x${canvas.height}, `
        + `camera ${raw?.readyState ?? 'none'}${raw?.muted ? ' muted' : ''}, sent ${track?.readyState ?? 'none'}, time ${video.currentTime.toFixed(1)}`;
    },
    async set(value) {
      if (value) segmenter = await load();
      previous = null;
      on = value;
      resetSpeed();
    },
    // Takes over a camera track and returns the track to send instead.
    async start(cameraTrack) {
      this.stop();
      raw = cameraTrack;
      video.srcObject = new MediaStream([raw]);
      document.body.append(video);
      await video.play();
      resize();
      paint();
      track = canvas.captureStream(24).getVideoTracks()[0];
      resetSpeed();
      loop(++run);
      return track;
    },
    // Also turns the camera itself off.
    stop() {
      run += 1;
      raw?.stop();
      track?.stop();
      raw = track = null;
      video.srcObject = null;
      video.remove();
    },
  };
}
