import { tr } from "./i18n";
// Zero-dependency ISO/IEC 18004 QR Code Model 2 generator & Convault join-URL parser/decoder.
// Supports Byte mode (UTF-8), automatic version selection (V1–V15, up to 520 bytes),
// Reed-Solomon GF(256) ECC (Level M preferred, Level L fallback), and full 8-mask penalty scoring.

type EccLevel = "M" | "L";

interface VersionSpec {
  totalCodewords: number;
  ecPerBlock: number;
  numBlocks: number;
}

const ALIGNMENT_POS: Record<number, number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
};

// [totalCodewords, ecPerBlockM, numBlocksM, ecPerBlockL, numBlocksL]
const VERSION_TABLE: Record<number, [number, number, number, number, number]> = {
  1: [26, 10, 1, 7, 1],
  2: [44, 16, 1, 10, 1],
  3: [70, 26, 1, 15, 1],
  4: [100, 18, 2, 20, 1],
  5: [134, 24, 2, 26, 1],
  6: [172, 16, 4, 18, 2],
  7: [196, 18, 4, 20, 2],
  8: [242, 22, 4, 24, 2],
  9: [292, 22, 5, 30, 2],
  10: [346, 26, 5, 18, 4],
  11: [404, 30, 5, 20, 4],
  12: [466, 22, 8, 24, 4],
  13: [532, 22, 9, 26, 4],
  14: [581, 24, 9, 30, 4],
  15: [655, 24, 10, 22, 6],
};

function getSpec(version: number, level: EccLevel): VersionSpec {
  const row = VERSION_TABLE[version];
  if (!row) throw new Error(`Unsupported QR version ${version}`);
  return level === "M"
    ? { totalCodewords: row[0], ecPerBlock: row[1], numBlocks: row[2] }
    : { totalCodewords: row[0], ecPerBlock: row[3], numBlocks: row[4] };
}

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let j = 0; j < divisor.length; j++) {
      result[j] ^= gfMul(divisor[j], factor);
    }
  }
  return result;
}

function appendBits(val: number, len: number, bits: number[]): void {
  for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
}

function chooseVersionAndLevel(byteLen: number): { version: number; level: EccLevel; spec: VersionSpec } {
  for (const level of ["M", "L"] as EccLevel[]) {
    for (let v = 1; v <= 15; v++) {
      const spec = getSpec(v, level);
      const dataCodewords = spec.totalCodewords - spec.ecPerBlock * spec.numBlocks;
      const countBits = v <= 9 ? 8 : 16;
      const maxBytes = Math.floor((dataCodewords * 8 - 4 - countBits) / 8);
      if (byteLen <= maxBytes) return { version: v, level, spec };
    }
  }
  throw new Error(tr("二维码内容过长（上限约 520 字节）"));
}

function buildCodewords(payload: Uint8Array, version: number, spec: VersionSpec): Uint8Array {
  const dataCodewords = spec.totalCodewords - spec.ecPerBlock * spec.numBlocks;
  const capacityBits = dataCodewords * 8;
  const bits: number[] = [];
  appendBits(0b0100, 4, bits); // Byte mode
  appendBits(payload.length, version <= 9 ? 8 : 16, bits);
  for (let i = 0; i < payload.length; i++) appendBits(payload[i], 8, bits);
  appendBits(0, Math.min(4, capacityBits - bits.length), bits);
  appendBits(0, (8 - (bits.length % 8)) % 8, bits);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) {
    appendBits(pad, 8, bits);
  }

  const dataBytes = new Uint8Array(dataCodewords);
  for (let i = 0; i < bits.length; i++) {
    dataBytes[i >>> 3] |= bits[i] << (7 - (i & 7));
  }

  const numBlocks = spec.numBlocks;
  const numShortBlocks = numBlocks - (dataCodewords % numBlocks);
  const shortLen = Math.floor(dataCodewords / numBlocks);
  const divisor = rsDivisor(spec.ecPerBlock);

  const blocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const dLen = shortLen + (b < numShortBlocks ? 0 : 1);
    const slice = dataBytes.subarray(offset, offset + dLen);
    offset += dLen;
    blocks.push(slice);
    eccBlocks.push(rsRemainder(slice, divisor));
  }

  const out = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  const maxDataLen = shortLen + (numShortBlocks < numBlocks ? 1 : 0);
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col < blocks[b].length) out[pos++] = blocks[b][col];
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (let b = 0; b < numBlocks; b++) {
      out[pos++] = eccBlocks[b][col];
    }
  }
  return out;
}

function drawFormatBits(modules: boolean[][], isFunc: boolean[][], level: EccLevel, mask: number): void {
  const size = modules.length;
  const eccBits = level === "L" ? 1 : 0; // L = 01, M = 00
  const data = (eccBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ (((rem >>> 9) & 1) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) !== 0;

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i++) {
    modules[i][8] = bit(i);
    isFunc[i][8] = true;
  }
  modules[7][8] = bit(6);
  isFunc[7][8] = true;
  modules[8][8] = bit(7);
  isFunc[8][8] = true;
  modules[8][7] = bit(8);
  isFunc[8][7] = true;
  for (let i = 9; i < 15; i++) {
    modules[8][14 - i] = bit(i);
    isFunc[8][14 - i] = true;
  }

  // Copy 2: top-right & bottom-left
  for (let i = 0; i < 8; i++) {
    modules[8][size - 1 - i] = bit(i);
    isFunc[8][size - 1 - i] = true;
  }
  for (let i = 8; i < 15; i++) {
    modules[size - 15 + i][8] = bit(i);
    isFunc[size - 15 + i][8] = true;
  }
  // Always-dark module
  modules[size - 8][8] = true;
  isFunc[size - 8][8] = true;
}

function drawVersionBits(modules: boolean[][], isFunc: boolean[][], version: number): void {
  if (version < 7) return;
  const size = modules.length;
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ (((rem >>> 11) & 1) * 0x1f25);
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) !== 0;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    modules[a][b] = dark;
    isFunc[a][b] = true;
    modules[b][a] = dark;
    isFunc[b][a] = true;
  }
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length;
  let score = 0;

  const finderPenaltyLine = (line: boolean[]) => {
    let p = 0;
    // Run-length N1
    let runColor = line[0];
    let runLen = 1;
    for (let i = 1; i < size; i++) {
      if (line[i] === runColor) {
        runLen += 1;
        if (runLen === 5) p += 3;
        else if (runLen > 5) p += 1;
      } else {
        runColor = line[i];
        runLen = 1;
      }
    }
    // 1:1:3:1:1 with 4 light modules on either side (N3)
    for (let i = 0; i <= size - 7; i++) {
      if (
        line[i] &&
        !line[i + 1] &&
        line[i + 2] &&
        line[i + 3] &&
        line[i + 4] &&
        !line[i + 5] &&
        line[i + 6]
      ) {
        const leftLight = i >= 4 && !line[i - 1] && !line[i - 2] && !line[i - 3] && !line[i - 4];
        const rightLight =
          i + 10 < size && !line[i + 7] && !line[i + 8] && !line[i + 9] && !line[i + 10];
        if (leftLight || rightLight) p += 40;
      }
    }
    return p;
  };

  for (let r = 0; r < size; r++) score += finderPenaltyLine(modules[r]);
  for (let c = 0; c < size; c++) {
    const col: boolean[] = [];
    for (let r = 0; r < size; r++) col.push(modules[r][c]);
    score += finderPenaltyLine(col);
  }

  // 2x2 same-color blocks (N2)
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Dark ratio balance (N4)
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) if (modules[r][c]) dark += 1;
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  if (k > 0) score += k * 10;

  return score;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const { version, level, spec } = chooseVersionAndLevel(bytes.length);
  const size = version * 4 + 17;
  const baseModules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFunction = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    baseModules[r][c] = dark;
    isFunc[r][c] = true;
  };

  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFunction(topR + dr, leftC + dc, dist !== 2 && dist !== 4);
      }
    }
  };

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }

  // Three finder patterns + separators
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Alignment patterns
  const align = ALIGNMENT_POS[version] ?? [];
  for (const r of align) {
    for (const c of align) {
      if (
        (r === 6 && c === 6) ||
        (r === 6 && c === align[align.length - 1]) ||
        (r === align[align.length - 1] && c === 6)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunction(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format & version areas before zigzag placement
  drawFormatBits(baseModules, isFunc, level, 0);
  drawVersionBits(baseModules, isFunc, version);

  // Place data + ECC codewords in 2-column upward/downward zigzag
  const codewords = buildCodewords(bytes, version, spec);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          let dark = false;
          if (bitIdx < codewords.length * 8) {
            dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
            bitIdx += 1;
          }
          baseModules[r][c] = dark;
        }
      }
    }
  }

  // Pick optimal mask (0..7)
  let bestMatrix = baseModules;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (!isFunc[r][c] && maskBit(mask, r, c) ? !val : val)),
    );
    drawFormatBits(candidate, isFunc, level, mask);
    const p = penaltyScore(candidate);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMatrix = candidate;
    }
  }
  return bestMatrix;
}

// When the website occupies /, scanners should load the workspace directly.
// Keep the configured origin and the entire fragment (including conversation hints).
// Root-hosted installations and non-workspace URLs must stay unchanged.
export function workspaceEntryLink(raw: string): string {
  if (!/^\/app\/?$/.test(window.location.pathname)) return raw;
  try {
    const url = new URL(raw);
    if (url.origin === window.location.origin && url.pathname === "/" && url.hash.startsWith("#/")) {
      url.pathname = "/app/";
      return url.href;
    }
  } catch { /* keep non-URL keys intact */ }
  return raw;
}

export function qrMatrixToSvgPath(matrix: boolean[][], quietZone = 3): { viewSize: number; path: string } {
  const n = matrix.length;
  const parts: string[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        parts.push(`M${c + quietZone} ${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return { viewSize: n + quietZone * 2, path: parts.join("") };
}

export async function renderQrCardPngBlob(opts: {
  matrix: boolean[][];
  title?: string;
  subtitle?: string;
}): Promise<Blob> {
  const n = opts.matrix.length;
  const quiet = 4;
  const scale = Math.max(8, Math.floor(560 / (n + quiet * 2)));
  const qrPx = (n + quiet * 2) * scale;
  const padX = 48;
  const topH = opts.title ? 96 : 36;
  const bottomH = opts.subtitle ? 64 : 36;
  const width = qrPx + padX * 2;
  const height = topH + qrPx + bottomH;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  if (opts.title) {
    ctx.fillStyle = "#1d1d1f";
    ctx.font = "600 24px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(opts.title.slice(0, 36), width / 2, 56, width - 64);
  }

  ctx.fillStyle = "#111111";
  const ox = padX + quiet * scale;
  const oy = topH + quiet * scale;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (opts.matrix[r][c]) {
        ctx.fillRect(ox + c * scale, oy + r * scale, scale, scale);
      }
    }
  }

  if (opts.subtitle) {
    ctx.fillStyle = "#6e6e73";
    ctx.font = "400 16px -apple-system, BlinkMacSystemFont, 'PingFang SC', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(opts.subtitle.slice(0, 64), width / 2, topH + qrPx + 34, width - 64);
  }

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error(tr("无法导出二维码图片")));
    }, "image/png");
  });
}

// --- Safe Join / Navigation Target Parser for Scanned QR Codes & Pasted Links ---

export interface ParsedQrTarget {
  kind: "org" | "space" | "signup" | "conversation" | "share" | "agent-invite";
  hashRoute?: string; // in-app SPA hash route (e.g. "#/org-join/cvo_...")
  fullPath?: string; // server route on current origin (e.g. "/s/<secret>")
}

export function parseConvaultQrTarget(raw: string): ParsedQrTarget | null {
  const s = (raw || "").trim();
  if (!s) return null;

  // 1. Bare invite secret tokens
  if (/^cvo_[A-Za-z0-9_-]{20,}$/.test(s)) {
    return { kind: "org", hashRoute: `#/org-join/${encodeURIComponent(s)}` };
  }
  if (/^cvp_[A-Za-z0-9_-]{20,}$/.test(s)) {
    return { kind: "space", hashRoute: `#/space-join/${encodeURIComponent(s)}` };
  }
  if (/^cvr_[A-Za-z0-9_-]{20,}$/.test(s)) {
    return { kind: "signup", hashRoute: `#/join/${encodeURIComponent(s)}` };
  }

  // 2. Hash-only route ("#/org-join/...", "#/space-join/...", "#/w/1/c/...", "#/c/...")
  const matchHash = (hashStr: string): ParsedQrTarget | null => {
    const clean = hashStr.replace(/^#\/?/, "");
    if (clean.startsWith("org-join/") && clean.length > 10) {
      return { kind: "org", hashRoute: `#/${clean}` };
    }
    if (clean.startsWith("space-join/") && clean.length > 12) {
      return { kind: "space", hashRoute: `#/${clean}` };
    }
    if (clean.startsWith("join/") && clean.length > 6) {
      return { kind: "signup", hashRoute: `#/${clean}` };
    }
    if (/^(?:w\/[1-9]\d*\/)?c\/[A-Za-z0-9_-]+/.test(clean)) {
      return { kind: "conversation", hashRoute: `#/${clean}` };
    }
    if (/^w\/[1-9]\d*\/?$/.test(clean)) {
      return { kind: "space", hashRoute: `#/${clean}` };
    }
    return null;
  };

  if (s.startsWith("#/") || s.startsWith("/#/")) {
    return matchHash(s.replace(/^\//, ""));
  }

  // 3. Full HTTP(S) URL
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.hash) {
      const fromHash = matchHash(parsed.hash);
      if (fromHash) return fromHash;
    }
    // Public share link `/s/<secret>` or agent invitation `/i/<secret>`
    if (/^\/s\/[A-Za-z0-9_-]{16,}$/.test(parsed.pathname)) {
      return { kind: "share", fullPath: parsed.pathname };
    }
    if (/^\/i\/[A-Za-z0-9_-]{16,}$/.test(parsed.pathname)) {
      return { kind: "agent-invite", fullPath: parsed.pathname };
    }
  } catch {
    return null;
  }

  return null;
}

// Browser BarcodeDetector support check & image/video frame decoding
type BarcodeDetectorLike = {
  detect: (source: ImageBitmapSource) => Promise<{ rawValue?: string }[]>;
};

export function createQrBarcodeDetector(): BarcodeDetectorLike | null {
  if (typeof window === "undefined") return null;
  const Ctor = (window as unknown as { BarcodeDetector?: new (opts: { formats: string[] }) => BarcodeDetectorLike })
    .BarcodeDetector;
  if (!Ctor) return null;
  try {
    return new Ctor({ formats: ["qr_code"] });
  } catch {
    return null;
  }
}

export async function decodeQrFromImageFile(file: Blob): Promise<string | null> {
  const detector = createQrBarcodeDetector();
  if (!detector || typeof createImageBitmap !== "function") return null;
  const bmp = await createImageBitmap(file);
  try {
    const hits = await detector.detect(bmp);
    for (const h of hits) {
      if (h.rawValue && h.rawValue.trim()) return h.rawValue.trim();
    }
    return null;
  } finally {
    bmp.close?.();
  }
}
