import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function crc32(buf) {
  let table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  const crc = crc32(Buffer.concat([typeBuf, data]));
  crcBuf.writeUInt32BE(crc, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function createPng(width, height) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8 bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // no interlace

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(height * stride);
  const cx = width / 2;
  const cy = height / 2;
  const r_box = width * 0.42;

  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const idx = y * stride + 1 + x * 4;
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      const dist = Math.sqrt(dx * dx + dy * dy);

      // Rounded background emblem
      if (dx < r_box && dy < r_box) {
        // Deep fantasy slate blue
        raw[idx] = 15;
        raw[idx + 1] = 23;
        raw[idx + 2] = 42;
        raw[idx + 3] = 255;

        // Golden border
        if (Math.max(dx, dy) > r_box - 8) {
          raw[idx] = 217;
          raw[idx + 1] = 119;
          raw[idx + 2] = 6;
          raw[idx + 3] = 255;
        }

        // Diamond / Loom star
        if (dx + dy < width * 0.28) {
          raw[idx] = 245;
          raw[idx + 1] = 158;
          raw[idx + 2] = 11;
          raw[idx + 3] = 255;
        }
        if (dist < width * 0.08) {
          raw[idx] = 254;
          raw[idx + 1] = 243;
          raw[idx + 2] = 199;
          raw[idx + 3] = 255;
        }
      } else {
        // Transparent
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
      }
    }
  }

  const idatData = zlib.deflateSync(raw);
  const png = Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idatData),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
  return png;
}

// Windows ICO format containing PNG data
function createIco(pngBuffer, width, height) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // 1 = ICO
  header.writeUInt16LE(1, 4); // count of images

  const entry = Buffer.alloc(16);
  entry.writeUInt8(width >= 256 ? 0 : width, 0);
  entry.writeUInt8(height >= 256 ? 0 : height, 1);
  entry.writeUInt8(0, 2); // color palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuffer.length, 8); // size of image data
  entry.writeUInt32LE(22, 12); // offset of image data (6 header + 16 entry)

  return Buffer.concat([header, entry, pngBuffer]);
}

if (!fs.existsSync("build")) fs.mkdirSync("build");
const png = createPng(256, 256);
fs.writeFileSync(path.join("build", "icon.png"), png);
const ico = createIco(png, 256, 256);
fs.writeFileSync(path.join("build", "icon.ico"), ico);

console.log("Generated build/icon.png and build/icon.ico successfully!");

