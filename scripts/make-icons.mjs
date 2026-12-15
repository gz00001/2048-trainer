// Draws the tab icon: four tiles on the site's dark ground, ordered the way the
// bot snakes its tiles (largest in the corner, in the accent colour).
// Writes web/favicon.svg, web/favicon.ico (16, 32, 48) and web/apple-touch-icon.png (180).
// Run with: node scripts/make-icons.mjs
import { writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";

// Hex versions of the tokens in web/tokens.css.
const GROUND = "#04090c"; // --color-paper
const TILES = [
  { x: 5, y: 5, c: "#bcf053" }, // --color-accent, the corner tile
  { x: 17, y: 5, c: "#e4f6fa" }, // --point-hi
  { x: 17, y: 17, c: "#86a3b3" }, // --point-mid
  { x: 5, y: 17, c: "#3b5062" }, // --point-lo
];
const TILE = 10;
const TILE_R = 2;
const GROUND_R = 6;

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
<rect width="32" height="32" rx="${GROUND_R}" fill="${GROUND}"/>
${TILES.map((t) => `<rect x="${t.x}" y="${t.y}" width="${TILE}" height="${TILE}" rx="${TILE_R}" fill="${t.c}"/>`).join("\n")}
</svg>
`;

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const inRound = (px, py, x, y, w, h, r) => {
  if (px < x || py < y || px > x + w || py > y + h) return false;
  const cx = Math.min(Math.max(px, x + r), x + w - r);
  const cy = Math.min(Math.max(py, y + r), y + h - r);
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
};

/** RGBA pixels at size x size, 4x4 supersampled. square: no rounded ground (iOS rounds it itself). */
function raster(size, square = false) {
  const px = new Uint8Array(size * size * 4);
  const S = 4;
  const shapes = [{ x: 0, y: 0, w: 32, h: 32, r: square ? 0 : GROUND_R, c: rgb(GROUND) }, ...TILES.map((t) => ({ x: t.x, y: t.y, w: TILE, h: TILE, r: TILE_R, c: rgb(t.c) }))];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < S; sy++)
        for (let sx = 0; sx < S; sx++) {
          const ux = ((x + (sx + 0.5) / S) / size) * 32;
          const uy = ((y + (sy + 0.5) / S) / size) * 32;
          let hit = null;
          for (const s of shapes) if (inRound(ux, uy, s.x, s.y, s.w, s.h, s.r)) hit = s.c;
          if (hit) { r += hit[0]; g += hit[1]; b += hit[2]; a++; }
        }
      const o = (y * size + x) * 4;
      if (a) { px[o] = Math.round(r / a); px[o + 1] = Math.round(g / a); px[o + 2] = Math.round(b / a); }
      px[o + 3] = Math.round((255 * a) / (S * S));
    }
  return px;
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function png(size, square) {
  const px = raster(size, square);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) Buffer.from(px.buffer, y * size * 4, size * 4).copy(rows, y * (size * 4 + 1) + 1);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function ico(sizes) {
  const images = sizes.map((s) => png(s));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((s, i) => {
    const e = 6 + 16 * i;
    head[e] = s >= 256 ? 0 : s;
    head[e + 1] = s >= 256 ? 0 : s;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(images[i].length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([head, ...images]);
}

await writeFile("web/favicon.svg", svg);
await writeFile("web/favicon.ico", ico([16, 32, 48]));
await writeFile("web/apple-touch-icon.png", png(180, true));
console.log("wrote web/favicon.svg, web/favicon.ico, web/apple-touch-icon.png");
