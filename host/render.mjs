// Turns what a script reports into a key image, drawn on an 80x80 canvas and scaled to the deck.
import { readFileSync } from "node:fs";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";

export const KEY_SIZE = 80;

// Built-in icons, 24x24 stroke paths. Scripts pick one with "@icon <name>".
const ICONS = {
  claude: '<path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3L5.3 18.7"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  next: '<path d="M9 5l7 7-7 7"/>',
  prev: '<path d="M15 5l-7 7 7 7"/>',
  play: '<path d="M7 4.5l12 7.5-12 7.5z"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  app: '<rect x="4" y="4" width="16" height="16" rx="4"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  volume: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  check: '<path d="M4 12.5l5 5L20 6.5"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.5M4 4v4h4M4 13a8 8 0 0 0 14.6 4.5M20 20v-4h-4"/>',
  code: '<path d="M8 7l-5 5 5 5M16 7l5 5-5 5"/>',
  git: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="8" r="2.5"/><path d="M6 8.5v7M18 10.5a6 6 0 0 1-6 6H8.5"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
};
export const ICON_NAMES = Object.keys(ICONS);

function escapeXml(text) {
  return String(text).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
}

function fit(text, max) {
  const s = String(text);
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

// Rough Helvetica Bold glyph widths, in em, to wrap text without a layout engine.
function charWidth(c) {
  if (" .,:;'|!iIjlft()[]".includes(c)) return 0.3;
  if ("mwMW".includes(c)) return 0.86;
  if (c >= "A" && c <= "Z") return 0.68;
  return 0.57;
}

function textWidth(s, fontSize) {
  let w = 0;
  for (const c of s) w += charWidth(c);
  return w * fontSize;
}

/** Word-wraps text into at most maxLines lines of maxWidth pixels, with an ellipsis when cut. */
export function wrapText(text, fontSize, maxWidth, maxLines) {
  const words = String(text).trim().split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  const push = () => { if (line) lines.push(line); line = ""; };
  for (let word of words) {
    // A word wider than a line is split.
    while (textWidth(word, fontSize) > maxWidth) {
      let cut = word.length;
      while (cut > 1 && textWidth(word.slice(0, cut), fontSize) > maxWidth) cut--;
      push();
      lines.push(word.slice(0, cut));
      word = word.slice(cut);
    }
    const candidate = line ? `${line} ${word}` : word;
    if (textWidth(candidate, fontSize) <= maxWidth) line = candidate;
    else { push(); line = word; }
  }
  push();
  if (lines.length > maxLines) {
    let last = lines[maxLines - 1];
    while (last.length > 1 && textWidth(last + "…", fontSize) > maxWidth) last = last.slice(0, -1);
    lines.splice(maxLines - 1, lines.length, last.replace(/\s+$/, "") + "…");
  }
  return lines;
}

function iconMarkup(icon, cx, cy, size, color, baseDir, weight = 1) {
  if (ICONS[icon]) {
    const scale = size / 24;
    return `<g transform="translate(${cx - size / 2} ${cy - size / 2}) scale(${scale})" fill="none" stroke="${color}" stroke-width="${(2 / Math.max(scale, 1)) * 1.1 * weight}" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</g>`;
  }
  if (/\.(svg|png|jpe?g)$/i.test(icon) && baseDir) {
    try {
      const file = path.resolve(baseDir, icon);
      const ext = path.extname(file).slice(1).toLowerCase();
      const mime = ext === "svg" ? "image/svg+xml" : ext === "png" ? "image/png" : "image/jpeg";
      const data = readFileSync(file).toString("base64");
      return `<image x="${cx - size / 2}" y="${cy - size / 2}" width="${size}" height="${size}" href="data:${mime};base64,${data}"/>`;
    } catch {
      return "";
    }
  }
  // Anything else is drawn as text: a letter, a number, a symbol.
  const glyph = fit(icon, 3);
  const fontSize = glyph.length === 1 ? size * 0.95 : size * 0.7;
  return `<text x="${cx}" y="${cy}" dy="0.35em" text-anchor="middle" font-size="${fontSize}" font-weight="700" fill="${color}">${escapeXml(glyph)}</text>`;
}

/**
 * Builds the key's SVG.
 * view fields (all optional): svg, color, fg, accent, icon, iconSize, value, top, title, footer,
 * progress (0-100), marker (0-100), dim, alert, pressed.
 */
export function renderSvg(view, baseDir) {
  const size = KEY_SIZE;
  let body;
  if (typeof view.svg === "string" && view.svg.trim().startsWith("<svg")) {
    body = `<image x="0" y="0" width="${size}" height="${size}" href="data:image/svg+xml;base64,${Buffer.from(view.svg).toString("base64")}"/>`;
  } else {
    const bg = view.color ?? "#16181d";
    const fg = view.fg ?? "#f2f4f7";
    const accent = view.accent ?? fg;
    const bottom = view.footer ?? view.title;
    const hasProgress = typeof view.progress === "number";
    const parts = [`<rect width="${size}" height="${size}" fill="${bg}"/>`];
    if (view.bgIcon) {
      // Large faint icon behind the content.
      const opacity = typeof view.bgOpacity === "number" ? view.bgOpacity : 0.22;
      parts.push(`<g opacity="${opacity}">${iconMarkup(view.bgIcon, 40, 40, 70, accent, baseDir, 2.6)}</g>`);
    }

    if (view.top !== undefined && view.top !== "") {
      parts.push(`<text x="8" y="17" font-size="13" font-weight="700" fill="${fg}" fill-opacity="0.75">${escapeXml(fit(view.top, 10))}</text>`);
    }
    const centerY = bottom ? (hasProgress ? 38 : 34) : 40;
    const hasTop = view.top !== undefined && view.top !== "";
    if (view.text !== undefined && view.text !== "") {
      // Wrapped text between the top label and the bottom text.
      const areaTop = hasTop ? 23 : 6;
      const areaBottom = hasProgress ? 51 : bottom ? 58 : 74;
      const maxLines = Math.max(1, Math.floor((areaBottom - areaTop) / 12));
      let fontSize = 12;
      let lines = wrapText(view.text, fontSize, 68, maxLines);
      if (lines.length === maxLines && lines.at(-1).endsWith("…")) {
        fontSize = 10.5;
        lines = wrapText(view.text, fontSize, 68, Math.max(1, Math.floor((areaBottom - areaTop) / 10.5)));
      }
      const lineHeight = fontSize * 1.12;
      const firstY = (areaTop + areaBottom) / 2 - ((lines.length - 1) * lineHeight) / 2;
      const tspans = lines
        .map((l, n) => `<tspan x="40" y="${(firstY + n * lineHeight).toFixed(1)}" dy="0.35em">${escapeXml(l)}</tspan>`)
        .join("");
      parts.push(`<text text-anchor="middle" font-size="${fontSize}" font-weight="700" fill="${fg}">${tspans}</text>`);
    } else if (view.value !== undefined && view.value !== "") {
      const v = fit(view.value, 8);
      const fontSize = v.length <= 3 ? 30 : v.length <= 5 ? 24 : 17;
      parts.push(`<text x="40" y="${centerY}" dy="0.35em" text-anchor="middle" font-size="${fontSize}" font-weight="800" fill="${fg}">${escapeXml(v)}</text>`);
    } else if (view.icon) {
      const iconSize = typeof view.iconSize === "number" ? Math.max(8, Math.min(KEY_SIZE, view.iconSize)) : bottom ? 32 : 40;
      parts.push(iconMarkup(view.icon, 40, centerY, iconSize, accent, baseDir));
    }
    if (hasProgress) {
      const pct = Math.max(0, Math.min(100, view.progress));
      parts.push(`<rect x="8" y="55" width="64" height="5" rx="2.5" fill="${fg}" fill-opacity="0.18"/>`);
      if (pct > 0) parts.push(`<rect x="8" y="55" width="${Math.max(5, (64 * pct) / 100)}" height="5" rx="2.5" fill="${accent}"/>`);
      if (typeof view.marker === "number") {
        const mx = 8 + (64 * Math.max(0, Math.min(100, view.marker))) / 100;
        parts.push(`<rect x="${mx - 1}" y="51" width="2" height="13" rx="1" fill="${fg}"/>`);
      }
    }
    if (bottom) {
      const b = fit(bottom, 11);
      const fontSize = b.length <= 7 ? 14 : b.length <= 9 ? 12 : 10.5;
      parts.push(`<text x="40" y="${hasProgress ? 74 : 70}" text-anchor="middle" font-size="${fontSize}" font-weight="700" fill="${fg}">${escapeXml(b)}</text>`);
    }
    body = parts.join("");
  }
  const overlays = [];
  if (view.dim) overlays.push(`<rect width="${size}" height="${size}" fill="#000" fill-opacity="0.5"/>`);
  if (view.glow) {
    // Pulsing white outline; glowPhase (0-1) is driven by the host's animation loop.
    const phase = typeof view.glowPhase === "number" ? view.glowPhase : 0.7;
    const color = typeof view.glowColor === "string" ? view.glowColor : "#ffffff";
    const a = (0.3 + 0.7 * phase).toFixed(3);
    overlays.push(
      `<defs><filter id="glow" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="${(1.5 + 2 * phase).toFixed(2)}"/></filter></defs>`,
      `<rect x="3" y="3" width="74" height="74" rx="11" fill="none" stroke="${color}" stroke-width="6" opacity="${a}" filter="url(#glow)"/>`,
      `<rect x="3" y="3" width="74" height="74" rx="11" fill="none" stroke="${color}" stroke-width="2" opacity="${a}"/>`,
    );
  }
  if (view.pressed) overlays.push(`<rect width="${size}" height="${size}" fill="#000" fill-opacity="0.4"/>`);
  if (view.alert) overlays.push(`<rect x="2" y="2" width="${size - 4}" height="${size - 4}" fill="none" stroke="#ff4d4f" stroke-width="4" rx="6"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" font-family="Helvetica Neue, Helvetica, Arial, sans-serif">${body}${overlays.join("")}</svg>`;
}

const BMP_HEADER = Buffer.from([
  0x42, 0x4d, 0x36, 0x4b, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00, 0x28, 0x00,
  0x00, 0x00, 0x50, 0x00, 0x00, 0x00, 0x50, 0x00, 0x00, 0x00, 0x01, 0x00, 0x18, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x4b, 0x00, 0x00, 0x13, 0x0b, 0x00, 0x00, 0x13, 0x0b, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

// Rendering loads system fonts and is slow; animations repeat the same frames, so keep recent ones.
const imageCache = new Map();
const IMAGE_CACHE_SIZE = 256;

function cached(key, render) {
  const out = imageCache.get(key) ?? render();
  imageCache.delete(key);
  imageCache.set(key, out);
  if (imageCache.size > IMAGE_CACHE_SIZE) imageCache.delete(imageCache.keys().next().value);
  return out;
}

function rasterize(svg, width) {
  return new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    font: { loadSystemFonts: true, defaultFontFamily: "Helvetica" },
    background: "#000000",
  }).render();
}

export function svgToPng(svg, width) {
  return cached(`png${width}:${svg}`, () => rasterize(svg, width).asPng());
}

function fitWidth(text, fontSize, maxWidth) {
  let s = String(text);
  if (textWidth(s, fontSize) <= maxWidth) return s;
  while (s.length > 1 && textWidth(s + "…", fontSize) > maxWidth) s = s.slice(0, -1);
  return s.trimEnd() + "…";
}

/** The Neo's 248x58 info screen. A notice { text, color, urgent } takes the place of the date; dots[page] colors a page dot. */
export function renderScreenSvg({ title, page, pages, time, date, notice, dots = {} }) {
  let position = "";
  if (pages > 12) position = `<text x="10" y="47" font-size="12" fill="#8b91a0">${page + 1} / ${pages}</text>`;
  else if (pages > 1) {
    for (let i = 0; i < pages; i++) position += `<circle cx="${13 + i * 11}" cy="43" r="${dots[i] ? 4 : 3}" fill="${dots[i] ?? "#f2f4f7"}" fill-opacity="${i === page || dots[i] ? 1 : 0.3}"/>`;
  }
  const left = pages > 12 ? 60 : 16 + pages * 11;
  const second = notice
    ? `<text x="238" y="50" text-anchor="end" font-size="12.5" font-weight="700" fill="${notice.urgent ? "#ffffff" : "#b4bac8"}">${escapeXml(fitWidth(notice.text, 12.5, 238 - left))}</text>`
    : `<text x="238" y="48" text-anchor="end" font-size="12" fill="#8b91a0">${escapeXml(date)}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="248" height="58" viewBox="0 0 248 58" font-family="Helvetica Neue, Helvetica, Arial, sans-serif"><rect width="248" height="58" fill="#000"/><text x="10" y="${pages < 2 ? 35 : 27}" font-size="18" font-weight="700" fill="#f2f4f7">${escapeXml(fit(title, 13))}</text>${position}<text x="238" y="30" text-anchor="end" font-size="24" font-weight="700" fill="#f2f4f7">${escapeXml(time)}</text>${second}</svg>`;
}

/** SVG to the Mini's key format: 80x80 BGR BMP, rotated 90 degrees and flipped. */
export function svgToMiniBmp(svg) {
  return cached(`bmp:${svg}`, () => renderBmp(svg));
}

function renderBmp(svg) {
  const { pixels: rgba, width: w, height: h } = rasterize(svg, KEY_SIZE);
  const out = Buffer.alloc(BMP_HEADER.length + KEY_SIZE * KEY_SIZE * 3);
  BMP_HEADER.copy(out, 0);
  let p = BMP_HEADER.length;
  for (let r = 0; r < KEY_SIZE; r++) {
    const x = KEY_SIZE - 1 - r;
    for (let c = 0; c < KEY_SIZE; c++) {
      const y = c;
      if (x < w && y < h) {
        const i = (y * w + x) * 4;
        out[p++] = rgba[i + 2];
        out[p++] = rgba[i + 1];
        out[p++] = rgba[i];
      } else {
        p += 3;
      }
    }
  }
  return out;
}
