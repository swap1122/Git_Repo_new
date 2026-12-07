# Claude HID Mobile (Android)

Mobile version of [Esp32-Claude-HID](https://github.com/adi04jan/Esp32-Claude-HID): the **Android phone replaces the host PC**.

```
 Target PC  <--Bluetooth HID--  ESP32-C3  <--USB-OTG serial--  Android phone (Chrome)  <--HTTPS-->  Claude API
     |                                                              ^
     +---- screen ---> phone camera  (or HDMI capture card on OTG) -+
```

- **Eyes:** phone back camera pointed at the target monitor (4-corner calibration flattens the photo),
  or the HDMI capture card plugged into the phone through a USB-OTG hub (appears as a USB camera; use "Full frame").
- **Hands:** the existing ESP32 firmware, unchanged. The page talks the same serial line protocol as `host/hidlink.py`
  (`K` keyboard, `M` absolute mouse, `S`/`R`/`U`) through **Web Serial**, which Chrome for Android supports from version 148.
- **Brain:** Claude (`claude-opus-5-5`) via the Messages API with tools `screenshot, click, move, drag, scroll, type_text, key, wait`.
  Needs your own Anthropic API key (console.anthropic.com). The key stays in the phone's browser storage.
- **Manual tab:** works without any API key — tap on the live view to click, type text, shortcut buttons.

## Marathi madhe setup

1. Phone var **Chrome (148 kiwa navin)** pahije. Chrome madhe ha page ugadha (HTTPS link, khali "Hosting" bagha).
2. ESP32 la **USB-OTG adapter** ne phone la joda. *Setup → Connect ESP32* → list madhun port nivda.
   ESP32 adhich target PC shi Bluetooth ne paired asla pahije ("ABKey HID").
3. *Camera → Start*. Phone camera asel tar target screen samor phone stand var theva, mag *Tap 4 corners* ne
   screen che 4 kopre tap kara. Target screen cha resolution (uda. 1920 × 1080) bhara.
   Capture card OTG hub madhe lavla asel tar list madhun to camera nivda ani *Full frame* dabaa.
4. *API key* bhara → Save.
5. *Claude* tab madhe kaam liha → **Run**. Kadhihi **Stop** dabaa (keys release hotat). ESP32 chi BOOT button = kill switch.

## Hosting

Camera and Web Serial need HTTPS. Easiest: enable **GitHub Pages** for this repo (Settings → Pages → branch `master`,
folder `/ (root)`), then open `https://swap1122.github.io/Git_Repo_new/mobile/` in Chrome on the phone and
"Add to Home screen". Nothing secret is in the page; your API key is typed on the phone and never committed.

## Limits

- iPhone is not supported: iOS browsers have no Web Serial / Web USB.
- Phone-camera mode is less accurate than a capture card (glare, moiré, small text). Keep the phone fixed; recalibrate if it moves.
- One OTG port: using the capture card *and* the ESP32 together needs a powered USB-OTG hub.
- The phone screen must stay on while a task runs (Android pauses background tabs).
- Each step sends a screenshot to the API, so long tasks cost tokens; prompt caching is on to reduce that.
