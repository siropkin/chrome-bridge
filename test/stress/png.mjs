// Reads pixels of a PNG for the stress suite's picture checks (P56: shot --box).
// No dependency: zlib and the five PNG row filters. 8-bit RGB or RGBA, not
// interlaced: what Chrome's captures and the worker's canvas write.
//
// usage: node test/stress/png.mjs <file> <cssWidth> <check…>
//   red@x,y    the pixel is the boxes' red (220, 38, 38), give or take
//   clear@x,y  the pixel is not red
//   nored      the picture holds no red pixel at all
//   taller@h   the picture is taller than h (CSS px): a legend was added
//   rgb@x,y,r,g,b  the pixel is that colour, give or take 24 a channel (a
//              screen's colour profile moves a capture's values a little)
//   size@w,h,dpr  the picture is w by h CSS px on a screen of that
//              devicePixelRatio: w×dpr by h×dpr picture px, give or take 1
//   edges@y,n  the row at y holds at least n hard edges (a dark pixel beside a
//              light one): fine stripes came out as stripes, not as a blur
// x,y are CSS px of the picture (cssWidth is how many CSS px its width holds,
// so the same check reads a 1x and a 2x capture); a negative y counts from the
// bottom edge. Prints "ok", or each check that failed with what it found.
import fs from 'node:fs';
import zlib from 'node:zlib';

export function decode(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let at = 8, width, height, type;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), name = buf.toString('latin1', at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len);
    if (name === 'IHDR') {
      [width, height, type] = [data.readUInt32BE(0), data.readUInt32BE(4), data[9]];
      if (data[8] !== 8 || ![2, 6].includes(type) || data[12]) throw new Error(`PNG kind not read here: depth ${data[8]}, color type ${type}, interlace ${data[12]}`);
    } else if (name === 'IDAT') idat.push(data);
    at += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3, stride = width * bpp, raw = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), out = px.subarray(y * stride, (y + 1) * stride), up = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[i - bpp] : 0, b = up ? up[i] : 0, c = up && i >= bpp ? up[i - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      out[i] = (line[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]) & 255;
    }
  }
  return { width, height, at: (x, y) => [...px.subarray(y * stride + x * bpp, y * stride + x * bpp + 3)] };
}
export const isRed = ([r, g, b]) => Math.abs(r - 220) <= 40 && g <= 90 && b <= 90;

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [file, cssWidth, ...checks] = process.argv.slice(2);
  const img = decode(fs.readFileSync(file)), k = img.width / Number(cssWidth), bad = [];
  for (const check of checks) {
    const [kind, arg = ''] = check.split('@');
    if (kind === 'nored') {
      let n = 0;
      for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) if (isRed(img.at(x, y))) n++;
      if (n) bad.push(`nored: ${n} red pixels`);
    } else if (kind === 'taller') {
      if (!(img.height > Number(arg) * k + 1)) bad.push(`taller@${arg}: the picture is ${img.height} px tall, ${Math.round(img.height / k)} CSS px`);
    } else if (kind === 'rgb') {
      const [cx, cy, ...want] = arg.split(',').map(Number);
      const x = Math.min(Math.round(cx * k), img.width - 1), y = Math.min(Math.round(cy * k), img.height - 1);
      const got = img.at(x, y);
      if (!want.every((c, i) => Math.abs(c - got[i]) <= 24)) bad.push(`${check}: rgb(${got}) at picture px ${x},${y}`);
    } else if (kind === 'size') {
      const [w, h, dpr = 1] = arg.split(',').map(Number);
      if (Math.abs(img.width - w * dpr) > 1 || Math.abs(img.height - h * dpr) > 1) bad.push(`${check}: the picture is ${img.width}x${img.height} px`);
    } else if (kind === 'edges') {
      const [cy, want] = arg.split(',').map(Number), y = Math.round(cy * k);
      let n = 0;
      for (let x = 1; x < img.width; x++) if (Math.abs(img.at(x, y)[0] - img.at(x - 1, y)[0]) > 128) n++;
      if (n < want) bad.push(`edges@${arg}: ${n} hard edges in the ${img.width} px of row ${y}`);
    } else {
      const [cx, cy] = arg.split(',').map(Number);
      const x = Math.round(cx * k), y = Math.round(cy < 0 ? img.height + cy * k : cy * k);
      const inside = (px, py) => px >= 0 && py >= 0 && px < img.width && py < img.height;
      const rgb = inside(x, y) ? img.at(x, y) : null;
      // red@: this pixel or one beside it. A 2.5 px line on a scaled-down
      // picture is antialiased, and at some widths the rounded pixel is the
      // line's soft edge (a 1280 px window at --max 640: 71% red). clear@ is
      // exact: far from any line by the fixture's design.
      const near = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => inside(x + dx, y + dy) && isRed(img.at(x + dx, y + dy)));
      if (!rgb) bad.push(`${check}: outside the ${img.width}x${img.height} picture`);
      else if ((kind === 'red' ? near : isRed(rgb)) !== (kind === 'red')) bad.push(`${check}: rgb(${rgb}) at picture px ${x},${y}`);
    }
  }
  console.log(bad.length ? bad.join(' · ') : 'ok');
  process.exit(bad.length ? 1 : 0);
}
