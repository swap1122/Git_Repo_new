// Sees the target PC: phone camera pointed at the monitor, or an HDMI capture card on USB-OTG
// (shows up as a camera on most Android phones). Optional 4-corner calibration flattens a
// camera photo of the monitor to a front-on screenshot, like host/camera.py does.

export class Vision {
  constructor(video) {
    this.video = video;
    this.stream = null;
    this.frameId = 0;
    this.outW = 1280;
    this.outH = 720;
    this.corners = null; // [[x,y] x4] in video pixels: top-left, top-right, bottom-right, bottom-left
    this.canvas = document.createElement("canvas");
    this.src = document.createElement("canvas");
    this._loadCalib();
  }

  static async cameras() {
    // Labels appear only after permission was granted once.
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === "videoinput");
  }

  async start(deviceId) {
    this.stop();
    const video = deviceId
      ? { deviceId: { exact: deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      : { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } };
    this.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    this.video.srcObject = this.stream;
    await this.video.play();
    localStorage.setItem("camId", deviceId || "");
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
  }

  get ready() { return !!this.stream && this.video.videoWidth > 0; }

  setScreenSize(w, h) {
    // Output size keeps the target screen's aspect ratio, max 1280 wide (fits Claude's image limits).
    const s = Math.min(1, 1280 / w);
    this.outW = Math.round(w * s);
    this.outH = Math.round(h * s);
    this._saveCalib();
  }

  setCorners(c) { this.corners = c; this._saveCalib(); }
  clearCorners() { this.corners = null; this._saveCalib(); }

  _saveCalib() {
    localStorage.setItem("calib", JSON.stringify({ corners: this.corners, outW: this.outW, outH: this.outH }));
  }
  _loadCalib() {
    try {
      const c = JSON.parse(localStorage.getItem("calib") || "null");
      if (c) { this.corners = c.corners; this.outW = c.outW; this.outH = c.outH; }
    } catch (_) {}
  }

  // Returns the canvas holding a front-on view of the target screen.
  grab() {
    if (!this.ready) throw new Error("camera not started");
    const vw = this.video.videoWidth, vh = this.video.videoHeight;
    this.frameId++;
    if (!this.corners) {
      // Capture card or camera already framed on the screen: just scale the whole frame.
      this.canvas.width = this.outW; this.canvas.height = this.outH;
      this.canvas.getContext("2d").drawImage(this.video, 0, 0, this.outW, this.outH);
      return this.canvas;
    }
    this.src.width = vw; this.src.height = vh;
    const sctx = this.src.getContext("2d", { willReadFrequently: true });
    sctx.drawImage(this.video, 0, 0);
    const sd = sctx.getImageData(0, 0, vw, vh).data;
    const W = this.outW, H = this.outH;
    this.canvas.width = W; this.canvas.height = H;
    const ctx = this.canvas.getContext("2d");
    const out = ctx.createImageData(W, H);
    const od = out.data;
    // Homography maps output pixel (u,v) -> video pixel (x,y).
    const h = homography([[0, 0], [W - 1, 0], [W - 1, H - 1], [0, H - 1]], this.corners);
    for (let v = 0; v < H; v++) {
      for (let u = 0; u < W; u++) {
        const d = h[6] * u + h[7] * v + 1;
        const x = Math.round((h[0] * u + h[1] * v + h[2]) / d);
        const y = Math.round((h[3] * u + h[4] * v + h[5]) / d);
        const o = (v * W + u) * 4;
        if (x >= 0 && y >= 0 && x < vw && y < vh) {
          const s = (y * vw + x) * 4;
          od[o] = sd[s]; od[o + 1] = sd[s + 1]; od[o + 2] = sd[s + 2];
        }
        od[o + 3] = 255;
      }
    }
    ctx.putImageData(out, 0, 0);
    return this.canvas;
  }

  // JPEG screenshot for Claude: { base64, frameId, width, height }
  screenshot(quality = 0.8) {
    const c = this.grab();
    const url = c.toDataURL("image/jpeg", quality);
    return { base64: url.slice(url.indexOf(",") + 1), dataUrl: url, frameId: this.frameId, width: c.width, height: c.height };
  }
}

// Solve the 8-parameter homography taking 4 src points to 4 dst points.
export function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [X, Y] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -x * X, -y * X]); b.push(X);
    A.push([0, 0, 0, x, y, 1, -x * Y, -y * Y]); b.push(Y);
  }
  return solve(A, b);
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    if (Math.abs(M[c][c]) < 1e-12) throw new Error("calibration corners are degenerate; tap them again");
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}
