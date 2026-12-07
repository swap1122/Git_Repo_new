// The "brain": Claude (Messages API, tool use) looks at screenshots and drives the ESP32.
// Runs entirely in the phone's browser with the user's own Anthropic API key.
// The SDK loads on first use, so manual control keeps working even if the CDN is unreachable.
const SDK_URL = "https://esm.sh/@anthropic-ai/sdk";

const MODEL = "claude-opus-5-5";
const MAX_STEPS = 40;

const SYSTEM = `You are operating a REAL, separate Windows PC. You see it only through a camera or HDMI capture card
attached to the user's Android phone, and you act on it only through a Bluetooth keyboard and absolute mouse (an ESP32).
Nothing is installed on that PC.

How to work:
- Every action tool returns a fresh screenshot. Coordinates are pixels in the latest screenshot; never hardcode them.
- Prefer keyboard shortcuts (Win, Win+R, Ctrl+L, Alt+Tab, Ctrl+C / Ctrl+V, Win+V clipboard history) over long mouse paths
  and over typing long text: they are faster and cheaper.
- Typing uses a US layout and ASCII only. Send long text in chunks and check that it landed.
- If the ESP32 reports "paused", stop and tell the user: they pressed the kill switch.
- Do read-only work unless the user clearly asks for a change. Never delete files or send messages/emails without the user
  explicitly asking for that exact action in this task.
- When the task is done, or you need the user, stop calling tools and reply in one or two short sentences
  in the user's language (they often write Marathi in Roman script; answer the same way).`;

const pt = { x: { type: "integer", description: "x pixel in the latest screenshot" }, y: { type: "integer", description: "y pixel in the latest screenshot" } };
const TOOLS = [
  { name: "screenshot", description: "Take a fresh screenshot of the target PC screen.", input_schema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "click", description: "Move the mouse to (x,y) and click.", input_schema: { type: "object", properties: { ...pt, button: { type: "string", enum: ["left", "right", "middle"] }, double: { type: "boolean" } }, required: ["x", "y"], additionalProperties: false } },
  { name: "move", description: "Move the mouse to (x,y) without clicking (hover).", input_schema: { type: "object", properties: pt, required: ["x", "y"], additionalProperties: false } },
  { name: "drag", description: "Left-drag from (x,y) to (x2,y2).", input_schema: { type: "object", properties: { ...pt, x2: { type: "integer" }, y2: { type: "integer" } }, required: ["x", "y", "x2", "y2"], additionalProperties: false } },
  { name: "scroll", description: "Scroll the wheel at (x,y). Positive clicks scroll up, negative down.", input_schema: { type: "object", properties: { ...pt, clicks: { type: "integer", minimum: -50, maximum: 50 } }, required: ["x", "y", "clicks"], additionalProperties: false } },
  { name: "type_text", description: "Type ASCII text (US layout, max 2000 chars). Use \\n for Enter.", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } },
  { name: "key", description: "Press a key or combo, e.g. 'enter', 'ctrl+c', 'win+r', 'alt+tab', 'f5'.", input_schema: { type: "object", properties: { combo: { type: "string" }, repeat: { type: "integer", minimum: 1, maximum: 200 } }, required: ["combo"], additionalProperties: false } },
  { name: "wait", description: "Wait for the screen to change (seconds, 1-10), then screenshot.", input_schema: { type: "object", properties: { seconds: { type: "integer", minimum: 1, maximum: 10 } }, required: ["seconds"], additionalProperties: false } },
].map((t) => ({ ...t, strict: true }));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Agent {
  constructor({ hid, vision, onLog, onShot }) {
    this.hid = hid; this.vision = vision;
    this.onLog = onLog || (() => {}); this.onShot = onShot || (() => {});
    this.messages = [];
    this.stopped = false;
  }

  setKey(apiKey) { this.apiKey = apiKey; this.client = null; }

  async _client() {
    if (!this.apiKey) throw new Error("add your Anthropic API key in Settings first");
    if (!this.client) {
      const { default: Anthropic } = await import(SDK_URL);
      this.client = new Anthropic({ apiKey: this.apiKey, dangerouslyAllowBrowser: true });
    }
    return this.client;
  }

  reset() { this.messages = []; }
  stop() { this.stopped = true; this.hid.aborted = true; }

  _shotBlocks(note = "") {
    const s = this.vision.screenshot();
    this.onShot(s.dataUrl);
    return [
      { type: "text", text: `${note}screen ${s.width}x${s.height}; frame ${s.frameId}; coordinates are screenshot pixels` },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: s.base64 } },
    ];
  }

  _frac(x, y) {
    const W = this.vision.outW, H = this.vision.outH;
    if (!(x >= 0 && y >= 0 && x < W && y < H)) throw new Error(`x,y must be inside the screenshot: 0..${W - 1}, 0..${H - 1}`);
    return [x / (W - 1), y / (H - 1)];
  }

  async _runTool(name, a) {
    const h = this.hid;
    switch (name) {
      case "screenshot": return this._shotBlocks();
      case "click": await h.click(...this._frac(a.x, a.y), a.button || "left", !!a.double); break;
      case "move": await h.move(...this._frac(a.x, a.y)); break;
      case "drag": await h.drag(...this._frac(a.x, a.y), ...this._frac(a.x2, a.y2)); break;
      case "scroll": await h.scroll(...this._frac(a.x, a.y), a.clicks); break;
      case "type_text": await h.typeText(a.text); break;
      case "key": await h.key(a.combo, a.repeat || 1); break;
      case "wait": await sleep(Math.min(10, Math.max(1, a.seconds)) * 1000); return this._shotBlocks();
      default: throw new Error(`unknown tool ${name}`);
    }
    await sleep(700); // let the screen settle before the next photo
    return this._shotBlocks("done. ");
  }

  async run(task) {
    const client = await this._client();
    this.stopped = false;
    this.messages.push({ role: "user", content: [{ type: "text", text: task }, ...this._shotBlocks("current ")] });
    for (let step = 0; step < MAX_STEPS; step++) {
      if (this.stopped) { this.onLog("⏹ stopped"); return; }
      const res = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        system: SYSTEM,
        tools: TOOLS,
        messages: this.messages,
        output_config: { effort: "medium" },
        cache_control: { type: "ephemeral" }, // screenshots pile up; caching keeps the replayed history cheap
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
      this.messages.push({ role: "assistant", content: res.content });
      for (const b of res.content) if (b.type === "text" && b.text.trim()) this.onLog("🤖 " + b.text.trim());
      if (res.stop_reason === "refusal") { this.onLog("Claude declined this request."); return; }
      if (res.stop_reason !== "tool_use") return;

      const results = [];
      for (const b of res.content) {
        if (b.type !== "tool_use") continue;
        if (this.stopped) { results.push({ type: "tool_result", tool_use_id: b.id, content: "stopped by user", is_error: true }); continue; }
        this.onLog(`🖱 ${b.name} ${JSON.stringify(b.input)}`);
        try {
          results.push({ type: "tool_result", tool_use_id: b.id, content: await this._runTool(b.name, b.input) });
        } catch (e) {
          this.onLog("⚠ " + e.message);
          results.push({ type: "tool_result", tool_use_id: b.id, content: e.message, is_error: true });
        }
      }
      this.messages.push({ role: "user", content: results });
    }
    this.onLog(`Stopped after ${MAX_STEPS} steps. Send "continue" to keep going.`);
  }
}
