// Motor DSP puro (sin DOM): chirp lineal + 16-FSK con alternancia de sub-bandas,
// correlación analítica Overlap-Save, Goertzel con ventana Hann y borrados RS.
import { FRAME_SYMBOLS, decodeSymbols } from './codec.js';

export const CHIRP_SEC = 0.22;
export const GUARD_SEC = 0.03;
export const SYM_SEC = 0.036;
export const TONE_SEC = 0.034;
export const INT_OFFSET_SEC = 0.004;
export const INT_SEC = 0.028;
export const DF = 50;
export const NUM_TONES = 32; // 16 pares + 16 impares
export const FRAME_SEC = CHIRP_SEC + GUARD_SEC + FRAME_SYMBOLS * SYM_SEC; // 1.69 s

export const BANDS = {
  silenciosa: {
    id: 'silenciosa',
    label: 'Silenciosa · Casi imperceptible (15.4–17.0 kHz)',
    base: 15400,
    df: DF,
    chirpLo: 15300,
    chirpHi: 17050,
    preEmphasis: true,
    defaultAmp: 0.90,
  },
  ultra: {
    id: 'ultra',
    label: 'Ultrasónica · Inaudible (17.0–18.5 kHz)',
    base: 17000,
    df: DF,
    chirpLo: 16900,
    chirpHi: 18650,
    preEmphasis: true,
    defaultAmp: 0.92,
  },
  suave: {
    id: 'suave',
    label: 'Audible suave · Respaldo (1.4–3.0 kHz)',
    base: 1400,
    df: DF,
    chirpLo: 1300,
    chirpHi: 3050,
    preEmphasis: false,
    defaultAmp: 0.42,
  },
};

export function toneFreq(band, symIndex, nibble) {
  const sub = symIndex & 1;
  return band.base + (nibble * 2 + sub) * band.df;
}

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// FFT radix-2 in-place (re, im de longitud potencia de 2)
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wStepRe = Math.cos(ang);
    const wStepIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
  if (inverse) {
    const inv = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= inv;
      im[i] *= inv;
    }
  }
}

export function synthesizeChirp(sampleRate, band, amplitude) {
  const amp = amplitude ?? band.defaultAmp ?? 0.88;
  const len = Math.round(CHIRP_SEC * sampleRate);
  const out = new Float32Array(len);
  const dur = len / sampleRate;
  const fade = Math.max(1, Math.round(0.02 * sampleRate)); // rampa de 20 ms sin chasquidos
  const f0 = band.chirpLo;
  const f1 = band.chirpHi;
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    const frac = len > 1 ? i / (len - 1) : 0;
    const phase = 2 * Math.PI * (f0 * t + (0.5 * (f1 - f0) * t * t) / dur);
    let env = 1;
    if (i < fade) env = 0.5 * (1 - Math.cos((Math.PI * i) / fade));
    else if (i >= len - fade) env = 0.5 * (1 - Math.cos((Math.PI * (len - 1 - i)) / fade));
    const pre = band.preEmphasis ? 0.62 + 0.38 * frac : 1;
    out[i] = amp * pre * env * Math.sin(phase);
  }
  return out;
}

export function synthesizeFrame(symbols, sampleRate, band, amplitude) {
  if (!symbols || symbols.length !== FRAME_SYMBOLS) {
    throw new Error(`Se esperaban ${FRAME_SYMBOLS} símbolos`);
  }
  const amp = amplitude ?? band.defaultAmp ?? 0.88;
  const chirp = synthesizeChirp(sampleRate, band, amp);
  const chirpLen = chirp.length;
  const guardLen = Math.round(GUARD_SEC * sampleRate);
  const totalLen = chirpLen + guardLen + Math.round(FRAME_SYMBOLS * SYM_SEC * sampleRate);
  const out = new Float32Array(totalLen);
  out.set(chirp, 0);

  const dataOffset = chirpLen + guardLen;
  const toneLen = Math.round(TONE_SEC * sampleRate);
  const fade = Math.max(1, Math.round(0.006 * sampleRate)); // rampa de 6 ms anti-"tic"

  for (let i = 0; i < FRAME_SYMBOLS; i++) {
    const start = dataOffset + Math.round(i * SYM_SEC * sampleRate);
    const toneIdx = (symbols[i] & 0x0f) * 2 + (i & 1);
    const freq = band.base + toneIdx * band.df;
    const pre = band.preEmphasis ? 0.62 + 0.38 * (toneIdx / (NUM_TONES - 1)) : 1;
    const w = (2 * Math.PI * freq) / sampleRate;
    for (let n = 0; n < toneLen && start + n < totalLen; n++) {
      let env = 1;
      if (n < fade) env = 0.5 * (1 - Math.cos((Math.PI * n) / fade));
      else if (n >= toneLen - fade) env = 0.5 * (1 - Math.cos((Math.PI * (toneLen - 1 - n)) / fade));
      out[start + n] = amp * pre * env * Math.sin(w * n);
    }
  }
  return out;
}

export function synthesizeProbe(sampleRate, band, amplitude) {
  const amp = amplitude ?? band.defaultAmp ?? 0.88;
  const chirp = synthesizeChirp(sampleRate, band, amp);
  const gap = Math.round(0.04 * sampleRate);
  const toneLen = Math.round(0.12 * sampleRate);
  const tones = [0, 10, 21, 31];
  const out = new Float32Array(chirp.length + gap + tones.length * toneLen);
  out.set(chirp, 0);
  const fade = Math.max(1, Math.round(0.012 * sampleRate));
  let pos = chirp.length + gap;
  for (const t of tones) {
    const w = (2 * Math.PI * (band.base + t * band.df)) / sampleRate;
    const pre = band.preEmphasis ? 0.62 + 0.38 * (t / (NUM_TONES - 1)) : 1;
    for (let n = 0; n < toneLen; n++) {
      let env = 1;
      if (n < fade) env = 0.5 * (1 - Math.cos((Math.PI * n) / fade));
      else if (n >= toneLen - fade) env = 0.5 * (1 - Math.cos((Math.PI * (toneLen - 1 - n)) / fade));
      out[pos + n] = amp * pre * env * Math.sin(w * n);
    }
    pos += toneLen;
  }
  return out;
}

export class AcousticDemodulator {
  constructor(sampleRate, bandId = 'silenciosa', opts = {}) {
    this.sampleRate = sampleRate;
    this.onFrame = opts.onFrame || (() => {});
    this.onMeter = opts.onMeter || (() => {});
    this.onChirp = opts.onChirp || (() => {});
    this.chirpRatio = opts.chirpRatio ?? 5.0;
    this.setBand(bandId);
  }

  setChirpRatio(r) {
    this.chirpRatio = Math.max(3.5, Math.min(12, Number(r) || 5.0));
  }

  setBand(bandId) {
    this.band = BANDS[bandId] || BANDS.silenciosa;
    const fs = this.sampleRate;

    this.chirpLen = Math.round(CHIRP_SEC * fs);
    this.guardLen = Math.round(GUARD_SEC * fs);
    this.payloadLen = Math.round(FRAME_SYMBOLS * SYM_SEC * fs);
    this.intOffsetLen = Math.round(INT_OFFSET_SEC * fs);
    this.intLen = Math.max(32, Math.round(INT_SEC * fs));
    this.maxOffsetMargin = Math.round(0.012 * fs);

    this.M = nextPow2(Math.ceil(this.chirpLen * 1.5));
    this.hop = this.M >> 2;
    this.lookback = Math.min(
      Math.round(0.02 * fs),
      Math.max(0, Math.floor((this.M - this.chirpLen - this.hop) / 2))
    );

    // Plantilla de chirp normalizada (respuesta uniforme sin pre-énfasis)
    const tmpl = synthesizeChirp(fs, { ...this.band, preEmphasis: false }, 1);
    let norm2 = 0;
    for (let i = 0; i < tmpl.length; i++) norm2 += tmpl[i] * tmpl[i];
    const scale = 1 / Math.sqrt(norm2 || 1);

    this.cRe = new Float64Array(this.M);
    this.cIm = new Float64Array(this.M);
    for (let i = 0; i < tmpl.length; i++) this.cRe[i] = tmpl[i] * scale;
    fft(this.cRe, this.cIm, false);
    for (let i = 0; i < this.M; i++) this.cIm[i] = -this.cIm[i]; // conjugado

    // Bins del espectro para correlación analítica y medidor de banda
    this.binLo = Math.max(1, Math.floor(((this.band.chirpLo - 200) * this.M) / fs));
    this.binHi = Math.min((this.M >> 1) - 1, Math.ceil(((this.band.chirpHi + 200) * this.M) / fs));
    this.bandLo = Math.max(1, Math.floor((this.band.base * this.M) / fs));
    this.bandHi = Math.min(
      (this.M >> 1) - 1,
      Math.ceil(((this.band.base + (NUM_TONES - 1) * this.band.df) * this.M) / fs)
    );

    // Ventana Hann y coeficientes Goertzel para los 32 tonos
    this.hann = new Float64Array(this.intLen);
    for (let n = 0; n < this.intLen; n++) {
      this.hann[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (this.intLen - 1)));
    }
    this.goertzelCoeff = new Float64Array(NUM_TONES);
    for (let t = 0; t < NUM_TONES; t++) {
      const f = this.band.base + t * this.band.df;
      this.goertzelCoeff[t] = 2 * Math.cos((2 * Math.PI * f) / fs);
    }

    // Ring buffer de 2.9 s y arrays de trabajo reutilizables
    this.ringLen = Math.ceil(fs * 2.9);
    this.ring = new Float32Array(this.ringLen);
    this.xRe = new Float64Array(this.M);
    this.xIm = new Float64Array(this.M);
    this.yRe = new Float64Array(this.M);
    this.yIm = new Float64Array(this.M);
    this.symWin = new Float64Array(this.intLen);
    this.bars = new Float32Array(16);

    // Offsets temporales a probar en la decodificación (0, ±4 ms, ±8 ms)
    this.decodeOffsets = [
      0,
      -Math.round(0.004 * fs),
      Math.round(0.004 * fs),
      -Math.round(0.008 * fs),
      Math.round(0.008 * fs),
    ];

    this.reset();
  }

  reset() {
    this.ring.fill(0);
    this.totalSamples = 0;
    this.blockIndex = 0;
    this.nextBlockEnd = this.M;
    this.candidates = [];
    this.lastDecodedStart = -this.sampleRate;
    this.ignoreChirpUntil = -1;
    this.bandNoiseEma = null;
    this.lastSnrDb = 0;
    this.channelBusyUntil = 0;
    this.chirpBusyUntil = 0;
  }

  isChannelBusy() {
    return this.totalSamples < Math.max(this.channelBusyUntil, this.chirpBusyUntil);
  }

  pushSamples(chunk) {
    if (!chunk || !chunk.length) return;
    let srcOff = 0;
    while (srcOff < chunk.length) {
      const untilBlock = this.nextBlockEnd - this.totalSamples;
      const take = Math.min(chunk.length - srcOff, Math.max(1, untilBlock));
      for (let i = 0; i < take; i++) {
        this.ring[(this.totalSamples + i) % this.ringLen] = chunk[srcOff + i];
      }
      this.totalSamples += take;
      srcOff += take;

      if (this.totalSamples >= this.nextBlockEnd) {
        this._analyzeBlock(this.nextBlockEnd);
        this.blockIndex++;
        this.nextBlockEnd += this.hop;
      }
      this._processCandidates();
    }
  }

  _readRing(absIndex) {
    return this.ring[((absIndex % this.ringLen) + this.ringLen) % this.ringLen];
  }

  _analyzeBlock(blockEnd) {
    const M = this.M;
    const winStart = blockEnd - M;
    for (let i = 0; i < M; i++) {
      this.xRe[i] = this._readRing(winStart + i);
      this.xIm[i] = 0;
    }
    fft(this.xRe, this.xIm, false);

    // 1. Medidor de espectro y energía en banda para CSMA
    const span = Math.max(1, this.bandHi - this.bandLo + 1);
    let bandEnergy = 0;
    const binPowers = [];
    for (let k = this.bandLo; k <= this.bandHi; k++) {
      const p = (this.xRe[k] * this.xRe[k] + this.xIm[k] * this.xIm[k]) / (M * M);
      bandEnergy += p;
      binPowers.push(p);
    }
    const bandPower = bandEnergy / span;

    // 16 barras de visualización en dB aproximado
    for (let b = 0; b < 16; b++) {
      const i0 = Math.floor((b * span) / 16);
      const i1 = Math.max(i0 + 1, Math.floor(((b + 1) * span) / 16));
      let mx = 1e-12;
      for (let i = i0; i < i1 && i < binPowers.length; i++) {
        if (binPowers[i] > mx) mx = binPowers[i];
      }
      this.bars[b] = 10 * Math.log10(mx + 1e-12);
    }

    // Estimación robusta del piso de ruido (mediana de la banda en este bloque)
    const sorted = [...binPowers].sort((a, b) => a - b);
    const blockMedian = sorted[sorted.length >> 1] || 1e-12;
    if (this.bandNoiseEma === null) {
      this.bandNoiseEma = blockMedian;
    } else if (bandPower < this.bandNoiseEma * 6) {
      this.bandNoiseEma = 0.88 * this.bandNoiseEma + 0.12 * blockMedian;
    }
    const snrDb = 10 * Math.log10((bandPower + 1e-12) / (this.bandNoiseEma + 1e-12));
    this.lastSnrDb = snrDb;

    if (snrDb > 7.5 && bandPower > 1e-13) {
      this.channelBusyUntil = Math.max(
        this.channelBusyUntil,
        this.totalSamples + Math.round(0.22 * this.sampleRate)
      );
    }

    this.onMeter({
      snrDb: Math.max(0, snrDb),
      bars: this.bars,
      busy: this.isChannelBusy(),
    });

    // 2. Correlación analítica en frecuencia: 2 * X[k] * conj(C[k]) dentro de la banda del chirp
    this.yRe.fill(0);
    this.yIm.fill(0);
    for (let k = this.binLo; k <= this.binHi; k++) {
      const xr = this.xRe[k], xi = this.xIm[k];
      const cr = this.cRe[k], ci = this.cIm[k];
      this.yRe[k] = 2 * (xr * cr - xi * ci);
      this.yIm[k] = 2 * (xr * ci + xi * cr);
    }
    fft(this.yRe, this.yIm, true);

    const validMax = M - this.chirpLen;
    let sumSq = 0;
    for (let m = 0; m <= validMax; m++) {
      const r = this.yRe[m], im = this.yIm[m];
      sumSq += r * r + im * im;
    }
    const rms = Math.sqrt(sumSq / (validMax + 1)) + 1e-12;

    const searchStart = this.blockIndex === 0 ? 0 : this.lookback;
    const searchEnd = Math.min(validMax, this.lookback + this.hop - 1);

    let peakVal = 0;
    let peakIdx = -1;
    for (let m = searchStart; m <= searchEnd; m++) {
      const mag = Math.hypot(this.yRe[m], this.yIm[m]);
      if (mag > peakVal) {
        peakVal = mag;
        peakIdx = m;
      }
    }

    const ratio = peakVal / rms;
    if (peakIdx >= 0 && ratio >= this.chirpRatio && peakVal > 1e-5) {
      // Buscar primer pico directo en [peakIdx - 15 ms, peakIdx] para evitar bloquear en un eco tardío
      const directBack = Math.round(0.015 * this.sampleRate);
      const scanLo = Math.max(1, peakIdx - directBack);
      let directIdx = peakIdx;
      for (let m = scanLo; m < peakIdx; m++) {
        const mag = Math.hypot(this.yRe[m], this.yIm[m]);
        const prev = Math.hypot(this.yRe[m - 1], this.yIm[m - 1]);
        const next = Math.hypot(this.yRe[m + 1], this.yIm[m + 1]);
        if (mag >= 0.65 * peakVal && mag >= prev && mag >= next) {
          directIdx = m;
          break;
        }
      }

      const chirpStart = winStart + directIdx;
      const dataStart = chirpStart + this.chirpLen + this.guardLen;
      const minSep = Math.round(0.18 * this.sampleRate);

      // Ignorar ecos de una trama ya decodificada o candidatos duplicados muy cercanos
      if (chirpStart < this.ignoreChirpUntil || Math.abs(chirpStart - this.lastDecodedStart) < minSep) return;
      const existing = this.candidates.find(c => Math.abs(c.chirpStart - chirpStart) < minSep);
      if (existing) {
        if (ratio > existing.ratio) {
          existing.chirpStart = chirpStart;
          existing.dataStart = dataStart;
          existing.ratio = ratio;
          existing.snrDb = snrDb;
        }
        return;
      }

      if (this.candidates.length >= 4) this.candidates.shift();
      this.candidates.push({ chirpStart, dataStart, ratio, snrDb });
      this.chirpBusyUntil = Math.max(this.chirpBusyUntil, dataStart + this.payloadLen);
      this.onChirp({ ratio, snrDb, chirpStart });
    }
  }

  _processCandidates() {
    if (!this.candidates.length) return;
    const ready = [];
    const remaining = [];
    for (const c of this.candidates) {
      if (this.totalSamples >= c.dataStart + this.payloadLen + this.maxOffsetMargin) {
        ready.push(c);
      } else {
        remaining.push(c);
      }
    }
    this.candidates = remaining;

    for (const cand of ready) {
      // Descartar si quedó demasiado viejo respecto al ring buffer o dentro de trama ya decodificada
      if (this.totalSamples - cand.dataStart > this.ringLen - 64) continue;
      if (cand.chirpStart < this.ignoreChirpUntil) continue;
      if (Math.abs(cand.chirpStart - this.lastDecodedStart) < Math.round(0.18 * this.sampleRate)) continue;

      const decoded = this._decodeAtCandidate(cand);
      if (decoded) {
        this.lastDecodedStart = cand.chirpStart;
        const frameEnd = cand.dataStart + this.payloadLen;
        this.ignoreChirpUntil = frameEnd - Math.round(0.1 * this.sampleRate);
        this.candidates = this.candidates.filter(c => c.chirpStart >= this.ignoreChirpUntil);
        this.chirpBusyUntil = Math.min(this.chirpBusyUntil, this.totalSamples);
        this.onFrame(decoded.packet, {
          snrDb: cand.snrDb,
          chirpRatio: cand.ratio,
          offsetMs: decoded.offsetMs,
          corrected: decoded.packet.corrected,
        });
      }
    }
  }

  _decodeAtCandidate(cand) {
    const fs = this.sampleRate;
    const N = this.intLen;
    const hann = this.hann;
    const symWin = this.symWin;

    for (const offsetSamples of this.decodeOffsets) {
      // 1. Calcular potencias Goertzel de las 16 portadoras de la sub-banda correspondiente en cada símbolo
      const powers = Array.from({ length: FRAME_SYMBOLS }, () => new Float64Array(16));
      const toneSamples = Array.from({ length: NUM_TONES }, () => []);
      let maxSymPeak = 0;

      for (let i = 0; i < FRAME_SYMBOLS; i++) {
        const symStart =
          cand.dataStart + offsetSamples + Math.round(i * SYM_SEC * fs) + this.intOffsetLen;
        for (let n = 0; n < N; n++) {
          symWin[n] = this._readRing(symStart + n) * hann[n];
        }

        const sub = i & 1;
        for (let nib = 0; nib < 16; nib++) {
          const t = nib * 2 + sub;
          const coeff = this.goertzelCoeff[t];
          let s1 = 0, s2 = 0;
          for (let n = 0; n < N; n++) {
            const s0 = symWin[n] + coeff * s1 - s2;
            s2 = s1;
            s1 = s0;
          }
          const p = Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
          powers[i][nib] = p;
          toneSamples[t].push(p);
          if (p > maxSymPeak) maxSymPeak = p;
        }
      }

      // 2. Blanqueamiento espectral por tono (mediana por portadora dentro de la misma trama)
      const eps = Math.max(1e-14, maxSymPeak * 1e-6);
      const toneFloor = new Float64Array(NUM_TONES);
      for (let t = 0; t < NUM_TONES; t++) {
        const arr = toneSamples[t].sort((a, b) => a - b);
        const q = arr[Math.floor(arr.length * 0.4)] || 0;
        toneFloor[t] = Math.max(q, eps);
      }

      // 3. Decisión dura + confianza por símbolo (margen mejor / segundo mejor)
      const nibbles = new Uint8Array(FRAME_SYMBOLS);
      const confidences = new Float64Array(FRAME_SYMBOLS);

      for (let i = 0; i < FRAME_SYMBOLS; i++) {
        const sub = i & 1;
        let best = 0;
        let bestVal = -1;
        let secondVal = 0;

        for (let nib = 0; nib < 16; nib++) {
          const t = nib * 2 + sub;
          const score = powers[i][nib] / toneFloor[t];
          if (score > bestVal) {
            secondVal = bestVal;
            bestVal = score;
            best = nib;
          } else if (score > secondVal) {
            secondVal = score;
          }
        }
        nibbles[i] = best;
        confidences[i] = bestVal / (Math.max(0, secondVal) + 1e-9);
      }

      const packet = decodeSymbols(nibbles, confidences);
      if (packet) {
        return { packet, offsetMs: (offsetSamples * 1000) / fs };
      }
    }
    return null;
  }
}
