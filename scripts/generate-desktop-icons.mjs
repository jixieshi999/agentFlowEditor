import { mkdirSync, writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const icons = new URL('../src-tauri/icons/', import.meta.url);
mkdirSync(icons, { recursive: true });

const uint32 = (value) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value >>> 0);
  return bytes;
};

function pngChunk(type, data) {
  const payload = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return Buffer.concat([uint32(data.length), payload, uint32(~crc)]);
}

function roundedRect(x, y, left, top, width, height, radius) {
  const dx = Math.max(left + radius - x, 0, x - left - width + radius);
  const dy = Math.max(top + radius - y, 0, y - top - height + radius);
  return dx * dx + dy * dy <= radius * radius;
}

// Rasterize the existing favicon's shapes in its 32-unit coordinate space.
function pixel(x, y) {
  if (!roundedRect(x, y, 0, 0, 32, 32, 8)) return [0, 0, 0, 0];
  if ((x - 21.5) ** 2 + (y - 23.5) ** 2 <= 3.5 ** 2) return [16, 185, 129, 255];
  const gradient = (x + y) / 64;
  const blue = [59 - 30 * gradient, 130 - 52 * gradient, 246 - 30 * gradient];
  let white = 0;
  if (roundedRect(x, y, 6, 7, 9, 18, 2.5)) white = 0.95;
  if (roundedRect(x, y, 17, 7, 9, 11, 2.5)) white = 0.6;
  return [...blue.map((channel) => channel + (255 - channel) * white), 255];
}

function makePng(size) {
  const header = Buffer.concat([uint32(size), uint32(size), Buffer.from([8, 6, 0, 0, 0])]);
  const stride = 1 + size * 4;
  const image = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const rgba = [0, 0, 0, 0];
      for (const dy of [0.25, 0.75]) {
        for (const dx of [0.25, 0.75]) {
          const sample = pixel((x + dx) * 32 / size, (y + dy) * 32 / size);
          for (let i = 0; i < 4; i++) rgba[i] += sample[i];
        }
      }
      const offset = y * stride + x * 4 + 1;
      if (rgba[3] > 0) {
        for (let i = 0; i < 3; i++) image[offset + i] = Math.round(rgba[i] * 255 / rgba[3]);
        image[offset + 3] = Math.round(rgba[3] / 4);
      }
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(image)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const pngs = new Map([16, 32, 48, 128, 256, 512, 1024].map((size) => [size, makePng(size)]));
for (const [name, size] of [['32x32.png', 32], ['128x128.png', 128], ['128x128@2x.png', 256], ['icon.png', 512]]) {
  writeFileSync(new URL(name, icons), pngs.get(size));
}

const icoSizes = [16, 32, 48, 128, 256];
const icoHeader = Buffer.alloc(6 + 16 * icoSizes.length);
icoHeader.writeUInt16LE(1, 2);
icoHeader.writeUInt16LE(icoSizes.length, 4);
let pngOffset = icoHeader.length;
for (const [index, size] of icoSizes.entries()) {
  const offset = 6 + index * 16;
  icoHeader[offset] = icoHeader[offset + 1] = size % 256;
  icoHeader.writeUInt16LE(1, offset + 4);
  icoHeader.writeUInt16LE(32, offset + 6);
  icoHeader.writeUInt32LE(pngs.get(size).length, offset + 8);
  icoHeader.writeUInt32LE(pngOffset, offset + 12);
  pngOffset += pngs.get(size).length;
}
writeFileSync(new URL('icon.ico', icons), Buffer.concat([icoHeader, ...icoSizes.map((size) => pngs.get(size))]));

const icnsChunks = [['icp5', 32], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024]]
  .map(([type, size]) => Buffer.concat([Buffer.from(type), uint32(pngs.get(size).length + 8), pngs.get(size)]));
const icnsPayload = Buffer.concat(icnsChunks);
writeFileSync(new URL('icon.icns', icons), Buffer.concat([Buffer.from('icns'), uint32(icnsPayload.length + 8), icnsPayload]));
console.log('Generated six Tauri icon files.');
