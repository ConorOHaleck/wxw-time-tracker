'use strict';

// Same palette as the status pill in the window (renderer/styles.css).
const COLORS = {
  green: [0xcc, 0xed, 0x03], // tracking
  amber: [0xf2, 0xd6, 0x58], // paused / saving to Airtable is retrying
  red: [0xff, 0x74, 0x77], // disconnected / a save needs attention
  blue: [0x6a, 0x75, 0xc9], // connected, no face being tracked
  grey: [0x8a, 0x86, 0x7b], // not set up yet
};
const RING = [0x2c, 0x2b, 0x26]; // dark outline so the dot reads on light and dark bars

/**
 * What the tray should say about the app right now: a badge color plus a
 * one-line description (used for the hover tooltip and the menu's status
 * line). A stuck Airtable save outranks everything else — it's the one
 * thing someone glancing at the tray must not miss.
 */
function trayStatus(s, configured) {
  if (!configured) return { color: 'grey', text: 'Setup needed' };
  if (s.writeStatus === 'blocked') {
    return { color: 'red', text: "Couldn't save to Airtable — needs attention" };
  }
  if (s.writeStatus === 'retrying') {
    return { color: 'amber', text: 'Saving to Airtable is delayed — retrying' };
  }
  if (!s.connected) return { color: 'red', text: `Disconnected (${s.bleState || 'idle'})` };
  if (s.paused) return { color: 'amber', text: 'Paused' };
  if (s.tracking) {
    return { color: 'green', text: `Tracking — ${s.adventureName || `face ${s.currentFacet}`}` };
  }
  return { color: 'blue', text: `Connected — face ${s.currentFacet || '-'} (not tracking)` };
}

const cache = new Map();

/**
 * The app icon with a status dot in the bottom-right corner. Built once per
 * color and cached. `base` is the full-size nativeImage of the app icon.
 */
function statusIcon(base, color) {
  const { nativeImage } = require('electron');
  if (!base || base.isEmpty()) return nativeImage.createEmpty();
  if (cache.has(color)) return cache.get(color);

  // Drawn at 32px and tagged @2x so it's crisp at 16pt (macOS) and on
  // high-DPI Windows taskbars alike.
  const SIZE = 32;
  const buf = Buffer.from(base.resize({ width: SIZE, height: SIZE, quality: 'best' }).toBitmap());
  const cx = SIZE - 9;
  const cy = SIZE - 9;
  const outerR = 8.5;
  const innerR = 6;
  const dot = COLORS[color] || COLORS.grey;

  // Pixels are native-order BGRA, premultiplied.
  const over = (i, rgb, a) => {
    if (a <= 0) return;
    const inv = 1 - a;
    buf[i] = Math.round(rgb[2] * a + buf[i] * inv);
    buf[i + 1] = Math.round(rgb[1] * a + buf[i + 1] * inv);
    buf[i + 2] = Math.round(rgb[0] * a + buf[i + 2] * inv);
    buf[i + 3] = Math.round(255 * a + buf[i + 3] * inv);
  };
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d > outerR + 1) continue;
      const i = (y * SIZE + x) * 4;
      over(i, RING, clamp01(outerR + 0.5 - d));
      over(i, dot, clamp01(innerR + 0.5 - d));
    }
  }

  const img = nativeImage.createFromBitmap(buf, { width: SIZE, height: SIZE, scaleFactor: 2 });
  cache.set(color, img);
  return img;
}

module.exports = { trayStatus, statusIcon, COLORS };
