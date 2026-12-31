import { createRequire } from 'node:module';
import { deflateSync, crc32 } from 'node:zlib';

const require = createRequire(import.meta.url);
const QRCode = require('./vendor/qrcode-terminal/QRCode/index.js');
const ErrorCorrectLevel = require('./vendor/qrcode-terminal/QRCode/QRErrorCorrectLevel.js');

function chunk(type, data) {
  const name = Buffer.from(type, 'ascii');
  const payload = Buffer.concat([name, data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(payload) >>> 0);
  return Buffer.concat([size, payload, checksum]);
}

export function makeQrMatrix(text) {
  const qr = new QRCode(-1, ErrorCorrectLevel.M);
  qr.addData(text);
  qr.make();
  return qr.modules;
}

export function renderQrPng(text, { scale = 8, border = 4 } = {}) {
  const modules = makeQrMatrix(text);
  const count = modules.length;
  const side = (count + border * 2) * scale;
  const stride = 1 + side * 4;
  const pixels = Buffer.alloc(stride * side, 255);
  for (let row = 0; row < side; row += 1) {
    pixels[row * stride] = 0;
    for (let col = 0; col < side; col += 1) {
      const moduleRow = Math.floor(row / scale) - border;
      const moduleCol = Math.floor(col / scale) - border;
      const dark = moduleRow >= 0 && moduleCol >= 0 && moduleRow < count && moduleCol < count &&
        modules[moduleRow][moduleCol];
      if (dark) {
        const offset = row * stride + 1 + col * 4;
        pixels[offset] = 0;
        pixels[offset + 1] = 0;
        pixels[offset + 2] = 0;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
