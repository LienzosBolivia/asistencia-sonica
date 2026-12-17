// Códec ONDA v2: trama compacta de 64 alumnos (máscara única con isAck + hop)
// con CRC-16 y Reed-Solomon RS(20, 14) sobre GF(256) (corrige hasta 3 errores o 6 borrados).
export const VERSION = 2;
export const PAYLOAD_BYTES = 14;
export const RS_PARITY = 6;
export const FRAME_BYTES = PAYLOAD_BYTES + RS_PARITY; // 20 bytes
export const FRAME_SYMBOLS = FRAME_BYTES * 2; // 40 nibbles (4 bits/símbolo)

export const FLAG_ACK = 1;

// ---- GF(256) con polinomio primitivo x^8 + x^4 + x^3 + x^2 + 1 (0x11d) ----
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
const gfDiv = (a, b) => {
  if (b === 0) throw new Error('GF(256) division by zero');
  return a === 0 ? 0 : EXP[(LOG[a] + 255 - LOG[b]) % 255];
};

function polyMul(p, q) {
  const r = new Uint8Array(p.length + q.length - 1);
  for (let i = 0; i < p.length; i++) {
    if (!p[i]) continue;
    for (let j = 0; j < q.length; j++) r[i + j] ^= gfMul(p[i], q[j]);
  }
  return r;
}

function polyEval(p, x) {
  let y = 0;
  for (let i = p.length - 1; i >= 0; i--) y = gfMul(y, x) ^ p[i];
  return y;
}

function trimPoly(p) {
  let end = p.length;
  while (end > 1 && p[end - 1] === 0) end--;
  return p.slice(0, end);
}

// Polinomio generador descendente para RS(20, 14), raíces α^0 .. α^5 (FCR = 0)
const GEN_DESC = (() => {
  let g = Uint8Array.of(1);
  for (let j = 0; j < RS_PARITY; j++) g = polyMul(g, Uint8Array.of(1, EXP[j]));
  return g;
})();

export function rsEncode(data) {
  if (data.length !== PAYLOAD_BYTES) {
    throw new Error(`rsEncode espera ${PAYLOAD_BYTES} bytes, recibió ${data.length}`);
  }
  const out = new Uint8Array(FRAME_BYTES);
  out.set(data, 0);
  for (let i = 0; i < PAYLOAD_BYTES; i++) {
    const coef = out[i];
    if (coef !== 0) {
      for (let j = 1; j < GEN_DESC.length; j++) out[i + j] ^= gfMul(GEN_DESC[j], coef);
    }
  }
  out.set(data, 0);
  return out;
}

function calcSyndromes(msg) {
  const s = new Uint8Array(RS_PARITY);
  let hasError = false;
  for (let j = 0; j < RS_PARITY; j++) {
    const aj = EXP[j];
    let acc = 0;
    for (let p = 0; p < msg.length; p++) acc = gfMul(acc, aj) ^ msg[p];
    s[j] = acc;
    if (acc !== 0) hasError = true;
  }
  return { s, hasError };
}

export function rsDecode(received, erasures = []) {
  if (received.length !== FRAME_BYTES) return null;
  const out = Uint8Array.from(received);
  const { s, hasError } = calcSyndromes(out);
  if (!hasError) return { data: out.slice(0, PAYLOAD_BYTES), corrected: 0 };

  const uniqueErasures = [...new Set(erasures)].filter(p => Number.isInteger(p) && p >= 0 && p < FRAME_BYTES);
  const eCount = uniqueErasures.length;
  if (eCount > RS_PARITY) return null;

  let eraseLoc = Uint8Array.of(1);
  const tSyn = Uint8Array.from(s);
  let tLen = RS_PARITY;

  for (const p of uniqueErasures) {
    const X = EXP[FRAME_BYTES - 1 - p];
    eraseLoc = polyMul(eraseLoc, Uint8Array.of(1, X));
    for (let j = 0; j < tLen - 1; j++) tSyn[j] = tSyn[j + 1] ^ gfMul(X, tSyn[j]);
    tLen--;
  }

  let sigma = Uint8Array.of(1);
  let old = Uint8Array.of(1);
  let L = 0;
  let shift = 1;
  let prevDelta = 1;

  for (let i = 0; i < tLen; i++) {
    let delta = tSyn[i];
    for (let j = 1; j <= L && j < sigma.length; j++) {
      delta ^= gfMul(sigma[j], tSyn[i - j]);
    }
    if (delta === 0) {
      shift++;
    } else {
      const scale = gfDiv(delta, prevDelta);
      const next = new Uint8Array(Math.max(sigma.length, old.length + shift));
      next.set(sigma);
      for (let j = 0; j < old.length; j++) next[j + shift] ^= gfMul(scale, old[j]);

      if (2 * L <= i) {
        old = sigma;
        sigma = next;
        L = i + 1 - L;
        prevDelta = delta;
        shift = 1;
      } else {
        sigma = next;
        shift++;
      }
    }
  }

  const maxUnknownErrors = (RS_PARITY - eCount) >> 1;
  if (L > maxUnknownErrors) return null;

  const errLoc = trimPoly(polyMul(eraseLoc, sigma));
  const totalDeg = errLoc.length - 1;
  if (totalDeg > RS_PARITY) return null;

  const errorPositions = [];
  for (let p = 0; p < FRAME_BYTES; p++) {
    const pos = FRAME_BYTES - 1 - p;
    const xInv = EXP[(255 - pos) % 255];
    if (polyEval(errLoc, xInv) === 0) errorPositions.push(p);
  }
  if (errorPositions.length !== totalDeg) return null;

  const prod = polyMul(s, errLoc);
  const omega = prod.slice(0, RS_PARITY);

  const deriv = new Uint8Array(Math.max(1, errLoc.length - 1));
  for (let i = 0; i < deriv.length; i += 2) deriv[i] = errLoc[i + 1];

  let corrected = 0;
  for (const p of errorPositions) {
    const pos = FRAME_BYTES - 1 - p;
    const X = EXP[pos];
    const xInv = EXP[(255 - pos) % 255];
    const denom = polyEval(deriv, xInv);
    if (denom === 0) return null;
    const mag = gfMul(X, gfDiv(polyEval(omega, xInv), denom));
    if (mag !== 0) {
      out[p] ^= mag;
      corrected++;
    }
  }

  if (calcSyndromes(out).hasError) return null;
  return { data: out.slice(0, PAYLOAD_BYTES), corrected };
}

// ---- CRC-16/CCITT-FALSE ----
export function crc16(bytes) {
  let c = 0xffff;
  for (const b of bytes) {
    c ^= b << 8;
    for (let i = 0; i < 8; i++) c = c & 0x8000 ? ((c << 1) ^ 0x1021) & 0xffff : (c << 1) & 0xffff;
  }
  return c;
}

// ---- Hash compacto de clave de aula (FNV-1a plegado a 8 bits) ----
export function hashKey(key) {
  const norm = String(key ?? '').trim().toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 24) ^ (h >>> 16) ^ (h >>> 8) ^ h) & 0xff;
}

export function idBit(id) {
  if (!Number.isInteger(id) || id < 1 || id > 64) return 0n;
  return 1n << BigInt(id - 1);
}

export function maskToIds(mask) {
  const out = [];
  for (let id = 1; id <= 64; id++) {
    if ((mask >> BigInt(id - 1)) & 1n) out.push(id);
  }
  return out;
}

export function idsToMask(ids) {
  let mask = 0n;
  for (const id of ids) mask |= idBit(id);
  return mask;
}

function writeMask(mask, buf, offset) {
  let m = BigInt.asUintN(64, mask);
  for (let i = 0; i < 8; i++) {
    buf[offset + i] = Number(m & 0xffn);
    m >>= 8n;
  }
}

function readMask(buf, offset) {
  let m = 0n;
  for (let i = 7; i >= 0; i--) {
    m = (m << 8n) | BigInt(buf[offset + i]);
  }
  return m;
}

function unpackAndCheck(data) {
  const version = data[0] >> 4;
  if (version !== VERSION) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint16(12) !== crc16(data.subarray(0, 12))) return null;
  const flags = data[0] & 0x0f;
  const isAck = (flags & FLAG_ACK) !== 0;
  const hop = (flags >> 1) & 0x07;
  return {
    version,
    isAck,
    hop,
    isHost: hop === 0,
    sessionId: view.getUint16(1),
    keyHash: data[3],
    mask: readMask(data, 4),
  };
}

export function encodeFrame({ sessionId, keyHash, isAck = false, hop = 0, mask = 0n }) {
  const payload = new Uint8Array(PAYLOAD_BYTES);
  const view = new DataView(payload.buffer);
  const flags = (((hop & 0x07) << 1) | (isAck ? FLAG_ACK : 0)) & 0x0f;
  payload[0] = (VERSION << 4) | flags;
  view.setUint16(1, sessionId & 0xffff);
  payload[3] = keyHash & 0xff;
  writeMask(mask, payload, 4);
  view.setUint16(12, crc16(payload.subarray(0, 12)));

  const codeword = rsEncode(payload);
  const symbols = new Uint8Array(FRAME_SYMBOLS);
  for (let i = 0; i < FRAME_BYTES; i++) {
    symbols[i * 2] = codeword[i] >> 4;
    symbols[i * 2 + 1] = codeword[i] & 0x0f;
  }
  return symbols;
}

export function decodeSymbols(symbols, confidences = null) {
  if (!symbols || symbols.length !== FRAME_SYMBOLS) return null;
  const bytes = new Uint8Array(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES; i++) {
    const hi = symbols[i * 2] & 0x0f;
    const lo = symbols[i * 2 + 1] & 0x0f;
    bytes[i] = (hi << 4) | lo;
  }

  const direct = rsDecode(bytes, []);
  if (direct) {
    const parsed = unpackAndCheck(direct.data);
    if (parsed) return { ...parsed, corrected: direct.corrected };
  }

  if (confidences && confidences.length === FRAME_SYMBOLS) {
    const ranked = Array.from({ length: FRAME_BYTES }, (_, i) => ({
      i,
      c: Math.min(confidences[i * 2], confidences[i * 2 + 1]),
    })).sort((a, b) => a.c - b.c);

    for (const count of [2, 4, 6]) {
      const erasures = ranked.slice(0, count).map(x => x.i);
      const res = rsDecode(bytes, erasures);
      if (res) {
        const parsed = unpackAndCheck(res.data);
        if (parsed) return { ...parsed, corrected: res.corrected };
      }
    }
  }
  return null;
}
