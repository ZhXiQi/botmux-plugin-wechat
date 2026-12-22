/**
 * Minimal pure-JavaScript ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1–10).
 *
 * Zero runtime dependencies. Renders crisp SVG (single path), `data:image/svg+xml;base64,...`
 * URLs for browser Dashboards, and compact Unicode half-block terminal QR art for CLI login.
 */

// GF(256) log/exp tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const out = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ out[0];
    for (let j = 0; j < ecLen - 1; j += 1) {
      out[j] = out[j + 1] ^ gfMul(gen[j + 1], factor);
    }
    out[ecLen - 1] = gfMul(gen[ecLen], factor);
  }
  return out;
}

// Format-info EC level indicator bits: L=01(1), M=00(0), Q=11(3), H=10(2)
const EC_BITS = Object.freeze({ L: 1, M: 0, Q: 3, H: 2 });

/**
 * ISO/IEC 18004 Table 9 RS block definitions for Versions 1–10.
 * Each entry: [totalDataCodewords, ecCodewordsPerBlock, group1Blocks, group1DataLen, group2Blocks, group2DataLen]
 */
const VERSION_TABLE = Object.freeze({
  L: [
    null,
    [19, 7, 1, 19, 0, 0],
    [34, 10, 1, 34, 0, 0],
    [55, 15, 1, 55, 0, 0],
    [80, 20, 1, 80, 0, 0],
    [108, 26, 1, 108, 0, 0],
    [136, 18, 2, 68, 0, 0],
    [156, 20, 2, 78, 0, 0],
    [194, 24, 2, 97, 0, 0],
    [232, 30, 2, 116, 0, 0],
    [274, 18, 2, 68, 2, 69],
  ],
  M: [
    null,
    [16, 10, 1, 16, 0, 0],
    [28, 16, 1, 28, 0, 0],
    [44, 26, 1, 44, 0, 0],
    [64, 18, 2, 32, 0, 0],
    [86, 24, 2, 43, 0, 0],
    [108, 16, 4, 27, 0, 0],
    [124, 18, 4, 31, 0, 0],
    [154, 22, 2, 38, 2, 39],
    [182, 22, 3, 36, 2, 37],
    [216, 26, 4, 43, 1, 44],
  ],
  Q: [
    null,
    [13, 13, 1, 13, 0, 0],
    [22, 22, 1, 22, 0, 0],
    [34, 18, 2, 17, 0, 0],
    [48, 26, 2, 24, 0, 0],
    [62, 18, 2, 15, 2, 16],
    [76, 24, 4, 19, 0, 0],
    [88, 18, 2, 14, 4, 15],
    [110, 22, 4, 18, 2, 19],
    [132, 20, 4, 16, 4, 17],
    [154, 24, 6, 19, 2, 20],
  ],
  H: [
    null,
    [9, 17, 1, 9, 0, 0],
    [16, 28, 1, 16, 0, 0],
    [26, 22, 2, 13, 0, 0],
    [36, 16, 4, 9, 0, 0],
    [46, 22, 2, 11, 2, 12],
    [60, 28, 4, 15, 0, 0],
    [66, 26, 4, 13, 1, 14],
    [86, 26, 4, 14, 2, 15],
    [100, 24, 4, 12, 4, 13],
    [122, 28, 6, 15, 2, 16],
  ],
});

// ISO/IEC 18004 Annex E alignment pattern center coordinates for Versions 1–10
const ALIGNMENT_CENTERS = Object.freeze([
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]);

function chooseVersion(byteLen, ecLevel) {
  const table = VERSION_TABLE[ecLevel];
  for (let v = 1; v <= 10; v += 1) {
    const totalDataBytes = table[v][0];
    // Byte mode overhead: 4 mode bits + (8 bits for v<=9, 16 bits for v>=10) char count
    const countBits = v <= 9 ? 8 : 16;
    const totalBits = 4 + countBits + byteLen * 8;
    if (Math.ceil(totalBits / 8) <= totalDataBytes) {
      return v;
    }
  }
  throw new RangeError(`QR payload too large (${byteLen} bytes) for versions 1-10 at EC ${ecLevel}`);
}

function buildDataCodewords(bytes, version, totalDataBytes) {
  const bits = [];
  const pushBits = (val, width) => {
    for (let i = width - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };
  // Mode indicator 0100 = Byte mode
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }
  const maxBits = totalDataBytes * 8;
  // Terminator (up to 4 zero bits)
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalDataBytes);
  const usedBytes = bits.length / 8;
  for (let i = 0; i < usedBytes; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i * 8 + j];
    }
    codewords[i] = b;
  }
  // Pad alternating 0xEC, 0x11
  for (let i = usedBytes, p = 0; i < totalDataBytes; i += 1, p += 1) {
    codewords[i] = p % 2 === 0 ? 0xec : 0x11;
  }
  return codewords;
}

function interleaveWithEcc(dataCodewords, spec) {
  const [, ecLen, g1Count, g1Len, g2Count, g2Len] = spec;
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Count; i += 1) {
    const block = dataCodewords.subarray(offset, offset + g1Len);
    offset += g1Len;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecLen));
  }
  for (let i = 0; i < g2Count; i += 1) {
    const block = dataCodewords.subarray(offset, offset + g2Len);
    offset += g2Len;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecLen));
  }

  const out = [];
  const maxDataLen = Math.max(g1Len, g2Len);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]);
    }
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const block of ecBlocks) {
      out.push(block[i]);
    }
  }
  return Uint8Array.from(out);
}

function formatBits(ecLevel, maskId) {
  const data = (EC_BITS[ecLevel] << 3) | maskId;
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version) {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createEmptyGrid(version) {
  const size = 17 + version * 4;
  const modules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFn = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    isFunction[idx] = 1;
  };

  // Finder patterns + 1-module white separator
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFn(r, c, inOuter && (onBorder || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version];
  for (const cr of centers) {
    for (const cc of centers) {
      // Skip overlaps with finder patterns
      if ((cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 8) || (cr >= size - 8 && cc <= 8)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(cr + dr, cc + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    if (!isFunction[6 * size + i]) setFn(6, i, i % 2 === 0);
    if (!isFunction[i * size + 6]) setFn(i, 6, i % 2 === 0);
  }

  // Reserve format info areas + fixed dark module
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFn(8, size - 1 - i, false);
    setFn(size - 1 - i, 8, false);
  }
  setFn(4 * version + 9, 8, true);

  // Version info (Versions >= 7)
  if (version >= 7) {
    const vBits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = Boolean((vBits >>> i) & 1);
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  return { size, modules, isFunction };
}

function placeDataBits(grid, codewords) {
  const { size, modules, isFunction } = grid;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol -= 1; // skip vertical timing column
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = rightCol - dx;
        const idx = r * size + c;
        if (isFunction[idx]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          const byte = codewords[bitIdx >>> 3];
          bit = (byte >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[idx] = bit;
      }
    }
    upward = !upward;
  }
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function applyFormatBits(modules, size, ecLevel, maskId) {
  const bits = formatBits(ecLevel, maskId);
  const topLeftCoords = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    const bit = (bits >>> (14 - i)) & 1;
    const [r1, c1] = topLeftCoords[i];
    modules[r1 * size + c1] = bit;
    if (i < 7) {
      modules[(size - 1 - i) * size + 8] = bit;
    } else {
      modules[8 * size + (size - 15 + i)] = bit;
    }
  }
}

function penaltyScore(modules, size) {
  let score = 0;
  // Rule 1: runs of >= 5 same-color modules in rows & columns
  for (let r = 0; r < size; r += 1) {
    let runVal = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const v = modules[r * size + c];
      if (v === runVal) runLen += 1;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runVal = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const v = modules[r * size + c];
      if (v === runVal) runLen += 1;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        score += 3;
      }
    }
  }
  // Rule 3: finder-like pattern 1011101 with 4 light modules on either side
  const checkLine = (get) => {
    for (let i = 0; i <= size - 11; i += 1) {
      const p1 =
        get(i) === 1 && get(i + 1) === 0 && get(i + 2) === 1 && get(i + 3) === 1 &&
        get(i + 4) === 1 && get(i + 5) === 0 && get(i + 6) === 1 &&
        get(i + 7) === 0 && get(i + 8) === 0 && get(i + 9) === 0 && get(i + 10) === 0;
      const p2 =
        get(i) === 0 && get(i + 1) === 0 && get(i + 2) === 0 && get(i + 3) === 0 &&
        get(i + 4) === 1 && get(i + 5) === 0 && get(i + 6) === 1 && get(i + 7) === 1 &&
        get(i + 8) === 1 && get(i + 9) === 0 && get(i + 10) === 1;
      if (p1 || p2) score += 40;
    }
  };
  for (let r = 0; r < size; r += 1) checkLine((c) => modules[r * size + c]);
  for (let c = 0; c < size; c += 1) checkLine((r) => modules[r * size + c]);

  // Rule 4: dark module ratio deviation from 50%
  let dark = 0;
  for (let i = 0; i < modules.length; i += 1) dark += modules[i];
  const pct = (dark * 100) / modules.length;
  const k = Math.floor(Math.abs(pct - 50) / 5);
  score += k * 10;
  return score;
}

export function encodeQrMatrix(text, { ecLevel = "Q" } = {}) {
  const level = Object.prototype.hasOwnProperty.call(EC_BITS, ecLevel) ? ecLevel : "Q";
  const bytes = Buffer.from(String(text || ""), "utf8");
  const version = chooseVersion(bytes.length, level);
  const spec = VERSION_TABLE[level][version];
  const dataCodewords = buildDataCodewords(bytes, version, spec[0]);
  const fullCodewords = interleaveWithEcc(dataCodewords, spec);

  const base = createEmptyGrid(version);
  placeDataBits(base, fullCodewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let maskId = 0; maskId < 8; maskId += 1) {
    const candidate = base.modules.slice();
    const maskFn = MASK_FNS[maskId];
    for (let r = 0; r < base.size; r += 1) {
      for (let c = 0; c < base.size; c += 1) {
        const idx = r * base.size + c;
        if (!base.isFunction[idx] && maskFn(r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    applyFormatBits(candidate, base.size, level, maskId);
    const sc = penaltyScore(candidate, base.size);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = maskId;
      bestModules = candidate;
    }
  }

  return {
    version,
    ecLevel: level,
    mask: bestMask,
    size: base.size,
    modules: bestModules,
  };
}

export function renderQrSvg(text, { ecLevel = "Q", margin = 4, moduleSize = 6 } = {}) {
  const { size, modules } = encodeQrMatrix(text, { ecLevel });
  const total = size + margin * 2;
  const px = total * moduleSize;
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r * size + c]) {
        parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" ` +
    `width="${px}" height="${px}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${parts.join("")}" fill="#000000"/>` +
    `</svg>`
  );
}

export function renderQrSvgDataUrl(text, opts = {}) {
  const svg = renderQrSvg(text, opts);
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

export function renderQrTerminal(text, { ecLevel = "Q", margin = 2, invert = false } = {}) {
  const { size, modules } = encodeQrMatrix(text, { ecLevel });
  const total = size + margin * 2;
  const isDark = (r, c) => {
    const mr = r - margin;
    const mc = c - margin;
    const dark = mr >= 0 && mr < size && mc >= 0 && mc < size ? modules[mr * size + mc] === 1 : false;
    return invert ? !dark : dark;
  };
  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = "";
    for (let c = 0; c < total; c += 1) {
      const top = isDark(r, c);
      const bot = r + 1 < total ? isDark(r + 1, c) : invert;
      if (top && bot) line += "█";
      else if (top && !bot) line += "▀";
      else if (!top && bot) line += "▄";
      else line += " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}
