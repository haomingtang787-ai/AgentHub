/**
 * Zero-dependency pure Node.js generator for a crisp 256x256 PNG + Windows ICO icon
 * (Obsidian hexagon emblem with Claude Amber, Codex Emerald, and Copilot Violet nodes).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const W = 256;
const H = 256;
const rgba = Buffer.alloc(W * H * 4, 0);

function blendPixel(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= W || y >= H || a <= 0) return;
  const idx = (y * W + x) * 4;
  const alpha = a / 255;
  const inv = 1 - alpha;
  rgba[idx] = Math.round(r * alpha + rgba[idx] * inv);
  rgba[idx + 1] = Math.round(g * alpha + rgba[idx + 1] * inv);
  rgba[idx + 2] = Math.round(b * alpha + rgba[idx + 2] * inv);
  rgba[idx + 3] = Math.min(255, Math.round(a + rgba[idx + 3] * inv));
}

function drawRoundedRect(x0, y0, w, h, rad, r, g, b, a) {
  for (let y = y0; y < y0 + h; y += 1) {
    for (let x = x0; x < x0 + w; x += 1) {
      const dx = Math.max(x0 + rad - x, 0, x - (x0 + w - rad - 1));
      const dy = Math.max(y0 + rad - y, 0, y - (y0 + h - rad - 1));
      const dist = Math.hypot(dx, dy);
      if (dist <= rad) {
        const edge = dist > rad - 1.5 ? Math.max(0, (rad - dist) / 1.5) : 1;
        blendPixel(x, y, r, g, b, Math.round(a * edge));
      }
    }
  }
}

function drawCircle(cx, cy, rad, r, g, b, a) {
  const minX = Math.max(0, Math.floor(cx - rad - 2));
  const maxX = Math.min(W - 1, Math.ceil(cx + rad + 2));
  const minY = Math.max(0, Math.floor(cy - rad - 2));
  const maxY = Math.min(H - 1, Math.ceil(cy + rad + 2));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= rad + 1) {
        const edge = dist > rad - 1 ? Math.max(0, (rad + 1 - dist) / 2) : 1;
        blendPixel(x, y, r, g, b, Math.round(a * edge));
      }
    }
  }
}

function drawLine(x1, y1, x2, y2, thickness, r, g, b, a) {
  const steps = Math.ceil(Math.hypot(x2 - x1, y2 - y1) * 2);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    drawCircle(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, thickness / 2, r, g, b, a);
  }
}

// 1. Fresh Porcelain-Sky rounded tile + crisp sky border
drawRoundedRect(12, 12, 232, 232, 54, 14, 165, 233, 255);
drawRoundedRect(19, 19, 218, 218, 48, 245, 250, 255, 255);

// 2. Subtle airy sky halo
drawCircle(128, 128, 82, 186, 230, 253, 120);

// 3. Connecting collaboration edges (triangle + center hub)
const pClaude = [128, 70];
const pCodex = [76, 164];
const pCopilot = [180, 164];
const pCenter = [128, 130];

drawLine(...pClaude, ...pCodex, 7, 125, 211, 252, 210);
drawLine(...pCodex, ...pCopilot, 7, 125, 211, 252, 210);
drawLine(...pCopilot, ...pClaude, 7, 125, 211, 252, 210);
drawLine(...pClaude, ...pCenter, 8, 2, 132, 199, 230);
drawLine(...pCodex, ...pCenter, 8, 2, 132, 199, 230);
drawLine(...pCopilot, ...pCenter, 8, 2, 132, 199, 230);

// 4. Center Gateway Hub
drawCircle(...pCenter, 18, 14, 165, 233, 255);
drawCircle(...pCenter, 8, 255, 255, 255, 255);

// 5. Three Fresh Agent Nodes: Claude (Amber), Codex (Mint), Copilot (Lavender)
drawCircle(...pClaude, 28, 245, 158, 11, 255);
drawCircle(...pClaude, 13, 255, 247, 237, 240);

drawCircle(...pCodex, 26, 16, 185, 129, 255);
drawCircle(...pCodex, 12, 236, 253, 245, 240);

drawCircle(...pCopilot, 26, 139, 92, 246, 255);
drawCircle(...pCopilot, 12, 245, 243, 255, 240);

// Encode valid PNG
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

const rawScanlines = Buffer.alloc((W * 4 + 1) * H);
for (let y = 0; y < H; y += 1) {
  const rowOff = y * (W * 4 + 1);
  rawScanlines[rowOff] = 0; // filter type None
  rgba.copy(rawScanlines, rowOff + 1, y * W * 4, (y + 1) * W * 4);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk('IHDR', ihdr),
  pngChunk('IDAT', zlib.deflateSync(rawScanlines, { level: 9 })),
  pngChunk('IEND', Buffer.alloc(0)),
]);

// Wrap 256x256 PNG directly inside valid Windows Vista+ ICO container (22-byte header + PNG payload)
const icoHeader = Buffer.alloc(22);
icoHeader.writeUInt16LE(0, 0);        // reserved
icoHeader.writeUInt16LE(1, 2);        // type = ICO
icoHeader.writeUInt16LE(1, 4);        // image count = 1
icoHeader[6] = 0;                     // width = 0 means 256px
icoHeader[7] = 0;                     // height = 0 means 256px
icoHeader[8] = 0;                     // palette
icoHeader[9] = 0;                     // reserved
icoHeader.writeUInt16LE(1, 10);       // planes
icoHeader.writeUInt16LE(32, 12);      // bpp
icoHeader.writeUInt32LE(png.length, 14);
icoHeader.writeUInt32LE(22, 18);      // offset to PNG data

const ico = Buffer.concat([icoHeader, png]);

const outDir = path.win32.resolve('d:\\Desktop\\学习\\gemini\\desktop');
fs.writeFileSync(path.win32.join(outDir, 'icon.png'), png);
fs.writeFileSync(path.win32.join(outDir, 'icon.ico'), ico);
console.log(JSON.stringify({ ok: true, png_bytes: png.length, ico_bytes: ico.length }));
