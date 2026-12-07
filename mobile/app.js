import { HidLink } from "./hid.js?v=3";
import { Vision } from "./vision.js?v=3";
import { Agent } from "./agent.js?v=3";

const $ = (id) => document.getElementById(id);
const logEl = $("log");
function log(msg) {
  const t = new Date().toLocaleTimeString();
  logEl.textContent += `[${t}] ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

const hid = new HidLink({ keyDelay: 40, log });
const vision = new Vision($("video"));
const agent = new Agent({ hid, vision, onLog: log, onShot: (url) => ($("lastShot").src = url) });

// ---- tabs
document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll("nav button").forEach((x) => x.classList.toggle("on", x === b));
  document.querySelectorAll("section").forEach((s) => s.classList.toggle("on", s.id === "tab-" + b.dataset.tab));
}));

function pill(el, ok, text) { el.textContent = text; el.className = "pill " + (ok ? "ok" : "bad"); }
const safe = (fn) => async (...a) => { try { await fn(...a); } catch (e) { log("⚠ " + e.message); } };

// ---- ESP32
async function refreshEsp() {
  const s = await hid.status();
  pill($("espPill"), s.connected && !s.paused, s.paused ? "ESP32 paused" : s.connected ? "ESP32 ✓" : "ESP32 BT ✕");
  $("espInfo").textContent = `USB ok · Bluetooth to PC: ${s.connected ? "connected" : "NOT connected"} · paused: ${s.paused ? "yes" : "no"}`;
}
const modeSel = $("connMode"); // advanced override; default = automatic
modeSel.value = localStorage.getItem("connMode") || HidLink.defaultMode() || "usb";
modeSel.onchange = () => localStorage.setItem("connMode", modeSel.value);
async function connectEsp() {
  if (hid.connected) await hid.disconnect();
  try {
    await hid.connect(null, modeSel.value);
  } catch (e) {
    if (e.name === "NotFoundError") throw new Error("no device chosen / none found. Try the other connection mode, check the OTG cable, and make sure the ESP32 is not still plugged into the PC.");
    if (/claim|Access denied|SecurityError/i.test(e.message + e.name)) throw new Error("the phone would not let Chrome use this USB device (" + e.message + "). Unplug and replug the ESP32, close other USB apps, and try again.");
    if (/Unable to find interface/i.test(e.message)) throw new Error("this board has a USB-serial chip (CH340/CP210x), not native USB; WebUSB mode cannot drive it.");
    throw e;
  }
  log("ESP32 connected over USB");
  await refreshEsp();
}
$("espBtn").onclick = safe(connectEsp);
$("unpauseBtn").onclick = safe(async () => { await hid.unpause(); await refreshEsp(); });
// Re-open a device this site was already allowed to use (no picker needed).
HidLink.api(modeSel.value)
  .then((api) => api.getPorts())
  .then((ports) => ports[0] && hid.connect(ports[0], modeSel.value).then(refreshEsp).then(() => log("ESP32 reconnected")))
  .catch(() => {});
const onUnplug = () => { hid.port = hid.writer = null; pill($("espPill"), false, "ESP32 ✕"); log("ESP32 unplugged"); };
navigator.serial?.addEventListener("disconnect", onUnplug);
navigator.usb?.addEventListener("disconnect", onUnplug);
if (!HidLink.defaultMode()) $("espInfo").textContent = "Ya browser madhe USB support nahi. Android var Chrome vapra.";
setInterval(() => hid.connected && !agent.busy && refreshEsp().catch(() => {}), 15000);

// ---- camera
async function listCams() {
  const sel = $("camSel"), cur = localStorage.getItem("camId") || "";
  const cams = await Vision.cameras();
  sel.innerHTML = '<option value="">Back camera</option>' + cams.map((c, i) => `<option value="${c.deviceId}">${c.label || "Camera " + (i + 1)}</option>`).join("");
  sel.value = cur;
}
async function startCam(id) {
  await vision.start(id);
  pill($("camPill"), true, "Camera ✓");
  await listCams();
  startLive();
}
$("camBtn").onclick = safe(() => startCam($("camSel").value));

// Pick the HDMI capture card automatically: on Android it is the camera "facing external"
// (or any camera that is neither front nor back). Capture card => full frame, no calibration.
async function autoCam() {
  if (!vision.ready) await startCam(localStorage.getItem("camId") || ""); // asks permission, unlocks labels
  const cams = await Vision.cameras();
  const ext = cams.find((c) => /external|usb|capture|hdmi/i.test(c.label)) || cams.find((c) => c.label && !/front|back|rear/i.test(c.label));
  if (ext) {
    if (localStorage.getItem("camId") !== ext.deviceId || !vision.ready) await startCam(ext.deviceId);
    vision.clearCorners(); saveSize(); calInfo();
    log("HDMI capture card selected: " + ext.label);
  } else {
    log("⚠ HDMI capture card not found as a camera on this phone; using the phone camera (calibrate in Setup).");
  }
}

// One tap does everything (Chrome needs one tap before it may show the USB picker).
async function autoSetup() {
  const btn = $("autoBtn");
  btn.disabled = true; btn.textContent = "Connecting…";
  try {
    if (!hid.connected) await safe(connectEsp)();
    await safe(autoCam)();
  } finally {
    btn.disabled = false;
    updateAutoBtn();
  }
}
function updateAutoBtn() {
  const ok = hid.connected && vision.ready;
  $("autoBtn").textContent = ok ? "✓ ESP32 + screen ready" : "🔌 Connect ESP32 + HDMI screen";
  $("autoBtn").className = ok ? "" : "pri";
}
$("autoBtn").onclick = autoSetup;
setInterval(updateAutoBtn, 2000);

// On open: if the camera was allowed before, start it straight away.
navigator.permissions?.query({ name: "camera" }).then((st) => st.state === "granted" && safe(autoCam)()).catch(() => {});
listCams().catch(() => {});

// ---- calibration
$("scrW").value = localStorage.getItem("scrW") || 1920;
$("scrH").value = localStorage.getItem("scrH") || 1080;
function saveSize() {
  const w = +$("scrW").value, h = +$("scrH").value;
  if (w > 0 && h > 0) { vision.setScreenSize(w, h); localStorage.setItem("scrW", w); localStorage.setItem("scrH", h); }
}
$("scrW").onchange = $("scrH").onchange = saveSize;
let calPts = null;
function calInfo() { $("calInfo").textContent = vision.corners ? "Calibrated ✓ (4 corners)" : "Full frame mode (capture card / camera already framed on the screen)"; }
$("calBtn").onclick = () => {
  if (!vision.ready) return log("⚠ start the camera first");
  calPts = [];
  document.querySelectorAll("#calWrap .dot").forEach((d) => d.remove());
  $("calInfo").textContent = "Tap: 1 var-dava (top-left)";
};
$("calClear").onclick = () => { vision.clearCorners(); saveSize(); calInfo(); };
$("calWrap").addEventListener("pointerdown", (e) => {
  if (!calPts) return;
  const r = $("video").getBoundingClientRect();
  const x = ((e.clientX - r.left) / r.width) * vision.video.videoWidth;
  const y = ((e.clientY - r.top) / r.height) * vision.video.videoHeight;
  calPts.push([x, y]);
  const d = document.createElement("div");
  d.className = "dot"; d.style.left = e.clientX - r.left + "px"; d.style.top = e.clientY - r.top + "px";
  $("calWrap").appendChild(d);
  const names = ["2 var-ujva (top-right)", "3 khali-ujva (bottom-right)", "4 khali-dava (bottom-left)"];
  if (calPts.length < 4) { $("calInfo").textContent = "Tap: " + names[calPts.length - 1]; return; }
  saveSize();
  vision.setCorners(calPts);
  calPts = null;
  calInfo();
  log("calibration saved");
});
calInfo();

// ---- live view + tap to click (manual tab)
let liveTimer = null;
function startLive() {
  if (liveTimer) return;
  const cv = $("live");
  liveTimer = setInterval(() => {
    if (!vision.ready || !$("tab-manual").classList.contains("on")) return;
    try {
      const src = vision.grab();
      cv.width = src.width; cv.height = src.height;
      cv.getContext("2d").drawImage(src, 0, 0);
    } catch (_) {}
  }, 500);
}
$("live").addEventListener("pointerdown", safe(async (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  const fx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const fy = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  const m = $("tapMode").value;
  if (m === "move") await hid.move(fx, fy);
  else await hid.click(fx, fy, m === "right" ? "right" : "left", m === "double");
}));
$("typeBtn").onclick = safe(async () => { await hid.typeText($("typeBox").value); $("typeBox").value = ""; });
$("comboBtn").onclick = safe(() => hid.key($("comboBox").value));
$("releaseBtn").onclick = safe(() => hid.release());
document.querySelectorAll(".keys [data-k]").forEach((b) => (b.onclick = safe(() => hid.key(b.dataset.k))));
document.querySelectorAll(".keys [data-s]").forEach((b) => (b.onclick = safe(() => hid.scroll(0.5, 0.5, +b.dataset.s))));

// ---- API key
const savedKey = localStorage.getItem("apiKey");
if (savedKey) { agent.setKey(savedKey); $("apiKey").placeholder = "saved ✓"; }
$("keySave").onclick = () => {
  const k = $("apiKey").value.trim();
  if (!k) return;
  localStorage.setItem("apiKey", k); agent.setKey(k);
  $("apiKey").value = ""; $("apiKey").placeholder = "saved ✓"; log("API key saved on this phone");
};
$("keyForget").onclick = () => { localStorage.removeItem("apiKey"); agent.setKey(null); $("apiKey").placeholder = "sk-ant-…"; log("API key removed"); };

// ---- Claude run
$("runBtn").onclick = safe(async () => {
  const task = $("task").value.trim();
  if (!task) return;
  if (!hid.connected) throw new Error("connect the ESP32 first (Setup tab)");
  if (!vision.ready) throw new Error("start the camera first (Setup tab)");
  if (agent.busy) return;
  agent.busy = true; $("runBtn").disabled = true;
  log("🧑 " + task); $("task").value = "";
  try { await agent.run(task); } finally { agent.busy = false; $("runBtn").disabled = false; }
});
$("stopBtn").onclick = safe(async () => { agent.stop(); await hid.release(); log("⏹ stop requested, keys released"); });
$("newBtn").onclick = () => { agent.reset(); log("— new conversation —"); };
