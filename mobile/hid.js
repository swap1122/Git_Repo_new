// ESP32 "ABKey HID" bridge over USB-OTG using Web Serial (Chrome for Android 148+).
// Same line protocol as host/hidlink.py in Esp32-Claude-HID:
//   K <mod> <k1..k6>   keyboard report      M <buttons> <x> <y> <wheel>  absolute mouse (0..32767)
//   S status   R release all   U un-pause   -> each answered by a line starting "OK" or "ERR"

const SHIFT = 0x02;
export const MODS = { ctrl: 0x01, control: 0x01, shift: 0x02, alt: 0x04, win: 0x08, gui: 0x08, meta: 0x08 };
export const NAMED = {
  enter: 0x28, return: 0x28, esc: 0x29, escape: 0x29, backspace: 0x2a, tab: 0x2b, space: 0x2c,
  capslock: 0x39, printscreen: 0x46, insert: 0x49, home: 0x4a, pageup: 0x4b, delete: 0x4c, del: 0x4c,
  end: 0x4d, pagedown: 0x4e, right: 0x4f, left: 0x50, down: 0x51, up: 0x52, menu: 0x65,
};
for (let i = 1; i <= 12; i++) NAMED["f" + i] = 0x39 + i;
const BUTTONS = { left: 1, right: 2, middle: 4 };
const ERRORS = {
  paused: "paused: the kill switch (BOOT button) on the ESP32 was pressed. Stop and wait for the user to resume.",
  "not connected": "not connected: pair 'ABKey HID' on the target PC (or it is out of range).",
  "send failed": "send failed: Bluetooth link congested; the last input may not have registered. Take a screenshot and check.",
};
export const MAX_TYPE = 2000;

// US layout: char -> [modifier, keycode]
const KEYS = { "\n": [0, 0x28], "\t": [0, 0x2b], " ": [0, 0x2c] };
"abcdefghijklmnopqrstuvwxyz".split("").forEach((c, i) => { KEYS[c] = [0, 0x04 + i]; KEYS[c.toUpperCase()] = [SHIFT, 0x04 + i]; });
"1234567890".split("").forEach((c, i) => { KEYS[c] = [0, 0x1e + i]; KEYS["!@#$%^&*()"[i]] = [SHIFT, 0x1e + i]; });
[[0x2d, "-", "_"], [0x2e, "=", "+"], [0x2f, "[", "{"], [0x30, "]", "}"], [0x31, "\\", "|"], [0x33, ";", ":"],
 [0x34, "'", '"'], [0x35, "`", "~"], [0x36, ",", "<"], [0x37, ".", ">"], [0x38, "/", "?"]]
  .forEach(([code, c, s]) => { KEYS[c] = [0, code]; KEYS[s] = [SHIFT, code]; });

export function charToKey(ch) {
  const k = KEYS[ch];
  if (!k) throw new Error(`can't type ${JSON.stringify(ch)}: only ASCII on a US keyboard layout is supported`);
  return k;
}

export function parseCombo(combo) {
  let mod = 0, key = 0;
  for (const part of combo.split("+")) {
    const name = part.trim().toLowerCase();
    if (name in MODS) mod |= MODS[name];
    else if (name in NAMED) key = NAMED[name];
    else if (name.length === 1) { const [m, k] = charToKey(name); mod |= m; key = k; }
    else throw new Error(`unknown key ${JSON.stringify(part.trim())} in ${JSON.stringify(combo)}`);
  }
  return [mod, key];
}

export function toAbs(frac) {
  if (!(frac >= 0 && frac <= 1)) throw new Error(`screen fraction ${frac} is outside 0..1`);
  return Math.round(frac * 32767);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HidLink {
  constructor({ keyDelay = 40, log = () => {} } = {}) {
    this.keyDelay = keyDelay;
    this.log = log;
    this.port = null;
    this.writer = null;
    this.lines = [];       // replies not yet consumed
    this.waiters = [];     // pending line resolvers
    this.chain = Promise.resolve(); // serialises commands: one at a time, like the Python lock
    this.x = 0; this.y = 0;
    this.aborted = false;
  }

  get connected() { return !!this.port; }

  // "serial": Web Serial (desktop Chrome; Android only where the OS exposes serial ports).
  // "usb": WebUSB + web-serial-polyfill, for CDC-ACM boards (ESP32-C3 native USB) on any Android Chrome.
  static defaultMode() {
    const android = /Android/i.test(navigator.userAgent);
    if (android && "usb" in navigator) return "usb";
    return "serial" in navigator ? "serial" : "usb" in navigator ? "usb" : null;
  }

  static async api(mode) {
    if (mode === "usb") {
      if (!("usb" in navigator)) throw new Error("WebUSB is not available in this browser. Use Chrome on Android.");
      return (await import("./vendor/web-serial-polyfill.js")).serial;
    }
    if (!("serial" in navigator)) throw new Error("Web Serial is not available here. Choose the USB (WebUSB) connection mode.");
    return navigator.serial;
  }

  async connect(port, mode = HidLink.defaultMode()) {
    this.port = port || (await (await HidLink.api(mode)).requestPort());
    await this.port.open({ baudRate: 115200 });
    // Keep DTR/RTS low: toggling them can reset the ESP32-C3 (same as hidlink.py).
    try { await this.port.setSignals({ dataTerminalReady: false, requestToSend: false }); } catch (_) {}
    this.writer = this.port.writable.getWriter();
    this._readLoop();
    await sleep(300);
    this.lines = [];
    return this.status();
  }

  async _readLoop() {
    const reader = this.port.readable.getReader();
    this.reader = reader;
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line.startsWith("OK") && !line.startsWith("ERR")) { if (line) this.log("esp32: " + line); continue; }
          const w = this.waiters.shift();
          if (w) w(line); else this.lines.push(line);
        }
      }
    } catch (e) {
      this.log("serial read stopped: " + e.message);
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
  }

  _nextLine(timeoutMs = 2000) {
    if (this.lines.length) return Promise.resolve(this.lines.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const idx = this.waiters.indexOf(done);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error("no reply from the ESP32"));
      }, timeoutMs);
      const done = (l) => { clearTimeout(t); resolve(l); };
      this.waiters.push(done);
    });
  }

  cmd(line) {
    const run = async () => {
      if (!this.writer) throw new Error("ESP32 not connected: tap 'Connect ESP32' first");
      this.lines = [];
      await this.writer.write(new TextEncoder().encode(line + "\n"));
      const r = await this._nextLine();
      if (r.startsWith("ERR")) {
        const reason = r.slice(4).trim();
        throw new Error(ERRORS[reason] || `ESP32 error: ${reason}`);
      }
      return r;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async status() {
    const r = await this.cmd("S");
    const out = {};
    for (const kv of r.split(/\s+/).slice(1)) { const [k, v] = kv.split("="); out[k] = v === "1"; }
    return out;
  }
  release() { return this.cmd("R"); }
  unpause() { return this.cmd("U"); }

  async _action(fn) {
    this.aborted = false;
    try { return await fn(); }
    catch (e) { try { await this.cmd("R"); } catch (_) {} throw e; }
  }
  async _report(line) {
    if (this.aborted) throw new Error("cancelled: stopped by the user; input released");
    await this.cmd(line);
  }
  async _tap(mod, key) {
    await this._report(`K ${mod} ${key} 0 0 0 0 0`);
    await sleep(this.keyDelay);
    await this._report("K 0 0 0 0 0 0 0");
    await sleep(this.keyDelay);
  }

  typeText(text) {
    if (text.length > MAX_TYPE) throw new Error(`send at most ${MAX_TYPE} characters per call`);
    const keys = [...text.replace(/\r\n/g, "\n")].map(charToKey); // validate all before typing anything
    return this._action(async () => {
      let n = 0;
      try { for (const [m, k] of keys) { await this._tap(m, k); n++; } }
      catch (e) { throw new Error(`${e.message} (typed ${n} of ${keys.length} characters)`); }
    });
  }

  key(combo, repeat = 1) {
    if (!(repeat >= 1 && repeat <= 200)) throw new Error("repeat must be 1..200");
    const [mod, key] = parseCombo(combo);
    return this._action(async () => { for (let i = 0; i < repeat; i++) await this._tap(mod, key); });
  }

  _mouse(buttons, wheel = 0) { return this._report(`M ${buttons} ${this.x} ${this.y} ${wheel}`); }
  _goto(fx, fy) { this.x = toAbs(fx); this.y = toAbs(fy); return this._mouse(0); }

  move(fx, fy) { toAbs(fx); toAbs(fy); return this._action(() => this._goto(fx, fy)); }

  click(fx, fy, button = "left", double = false) {
    if (!(button in BUTTONS)) throw new Error("button must be left, right or middle");
    toAbs(fx); toAbs(fy);
    return this._action(async () => {
      await this._goto(fx, fy);
      for (let i = 0; i < (double ? 2 : 1); i++) {
        await this._mouse(BUTTONS[button]); await sleep(this.keyDelay);
        await this._mouse(0); await sleep(this.keyDelay);
      }
    });
  }

  drag(fx1, fy1, fx2, fy2, steps = 8) {
    [fx1, fy1, fx2, fy2].forEach(toAbs);
    return this._action(async () => {
      await this._goto(fx1, fy1);
      await this._mouse(1);
      for (let i = 1; i <= steps; i++) {
        await sleep(this.keyDelay);
        this.x = toAbs(fx1 + ((fx2 - fx1) * i) / steps); this.y = toAbs(fy1 + ((fy2 - fy1) * i) / steps);
        await this._mouse(1);
      }
      await sleep(this.keyDelay);
      await this._mouse(0);
    });
  }

  scroll(fx, fy, clicks) {
    if (!(clicks >= -50 && clicks <= 50)) throw new Error("clicks must be -50..50 (positive scrolls up)");
    toAbs(fx); toAbs(fy);
    return this._action(async () => {
      await this._goto(fx, fy);
      for (let i = 0; i < Math.abs(clicks); i++) { await this._mouse(0, clicks > 0 ? 1 : -1); await sleep(this.keyDelay); }
    });
  }

  async disconnect() {
    try { await this.cmd("R"); } catch (_) {}
    try { await this.reader?.cancel(); } catch (_) {}
    try { this.writer?.releaseLock(); } catch (_) {}
    try { await this.port?.close(); } catch (_) {}
    this.port = this.writer = null;
  }
}
