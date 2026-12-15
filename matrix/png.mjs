// How many colours a PNG holds, decoded here so the check needs no package:
// 8-bit greyscale, RGB, palette, grey-alpha and RGBA, not interlaced.

import { inflateSync } from "node:zlib";

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** `{ colours, width, height }`, or `{ error }` for a file that is not a PNG this reads. */
export function pngColours(file) {
  if (file.length < 8 || file.readUInt32BE(0) !== 0x89504e47) return { error: "not a PNG" };
  let offset = 8;
  let header;
  const data = [];
  while (offset + 8 <= file.length) {
    const length = file.readUInt32BE(offset);
    const type = file.toString("latin1", offset + 4, offset + 8);
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR")
      header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colour: body[9], interlace: body[12] };
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (!header) return { error: "a PNG with no header" };
  const channels = CHANNELS[header.colour];
  if (header.depth !== 8 || !channels || header.interlace) return { error: `a PNG this check does not read (depth ${header.depth}, colour type ${header.colour})` };
  const raw = inflateSync(Buffer.concat(data));
  const stride = header.width * channels;
  const seen = new Set();
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < header.height; y++) {
    const at = y * (stride + 1);
    const filter = raw[at];
    const row = Buffer.from(raw.subarray(at + 1, at + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      row[x] = (row[x] + add) & 0xff;
    }
    for (let x = 0; x < stride && seen.size < 4096; x += channels) seen.add(row.toString("latin1", x, x + channels));
    previous = row;
  }
  return { colours: seen.size, width: header.width, height: header.height };
}
