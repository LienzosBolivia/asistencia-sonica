// Motor Web Audio unificado: captura PCM por AudioWorklet (con fallback a ScriptProcessor),
// reproducción de tramas chirp + 16-FSK a máxima potencia limpia, blanking anti-eco y Wake Lock.
import {
  BANDS,
  FRAME_SEC,
  AcousticDemodulator,
  synthesizeFrame,
  synthesizeProbe,
} from './dsp.js';

export { BANDS, FRAME_SEC };

export class AudioEngine {
  constructor() {
    this.bandId = 'silenciosa';
    this.chirpRatio = 5.0;
    this.txScale = 1.0;
    this.running = false;
    this.tx = false;
    this.sampleRate = 48000;
    this.blankUntil = 0;
    this.bandWarning = '';
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.captureNode = null;
    this.zeroGain = null;
    this.demod = null;
    this.wakeLock = null;
    this._onLog = () => {};
    this._onFrame = () => {};
    this._onMeter = () => {};
    this._onChirp = () => {};
  }

  async init({ onFrame, onMeter, onChirp, onLog } = {}) {
    if (this.running) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('El micrófono requiere HTTPS y un navegador compatible (Chrome o Safari).');
    }
    this._onFrame = onFrame || (() => {});
    this._onMeter = onMeter || (() => {});
    this._onChirp = onChirp || (() => {});
    this._onLog = onLog || (() => {});

    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      if (this.ctx.state === 'suspended') await this.ctx.resume();

      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
      if (this.ctx.state === 'suspended') await this.ctx.resume();

      this.sampleRate = this.ctx.sampleRate;
      this._checkBandSupport();

      this.demod = new AcousticDemodulator(this.sampleRate, this.bandId, {
        chirpRatio: this.chirpRatio,
        onFrame: (pkt, meta) => this._onFrame(pkt, meta),
        onMeter: m => this._onMeter(m),
        onChirp: c => this._onChirp(c),
      });

      this.source = this.ctx.createMediaStreamSource(this.stream);
      this.zeroGain = this.ctx.createGain();
      this.zeroGain.gain.value = 0;
      this.zeroGain.connect(this.ctx.destination);

      let modeLabel = 'AudioWorklet';
      if (this.ctx.audioWorklet) {
        try {
          await this.ctx.audioWorklet.addModule('./audio-worklet.js');
          const node = new AudioWorkletNode(this.ctx, 'pcm-capture');
          node.port.onmessage = ev => {
            if (!this.running) return;
            if (this.tx || performance.now() < this.blankUntil) return;
            this.demod.pushSamples(ev.data);
          };
          this.source.connect(node);
          node.connect(this.zeroGain);
          this.captureNode = node;
        } catch {
          modeLabel = this._attachFallbackProcessor();
        }
      } else {
        modeLabel = this._attachFallbackProcessor();
      }

      this.running = true;
      await this.acquireWakeLock();
      this._onLog(`Audio activo (${modeLabel}) · ${this.sampleRate} Hz`);
      if (this.bandWarning) this._onLog('AVISO: ' + this.bandWarning);
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  _attachFallbackProcessor() {
    const proc = this.ctx.createScriptProcessor(2048, 1, 1);
    proc.onaudioprocess = ev => {
      if (!this.running) return;
      if (this.tx || performance.now() < this.blankUntil) return;
      const input = ev.inputBuffer.getChannelData(0);
      this.demod.pushSamples(new Float32Array(input));
    };
    this.source.connect(proc);
    proc.connect(this.zeroGain);
    this.captureNode = proc;
    return 'ScriptProcessor';
  }

  _checkBandSupport() {
    const band = BANDS[this.bandId] || BANDS.silenciosa;
    const nyquist = this.sampleRate / 2;
    if (nyquist < band.chirpHi + 200) {
      this.bandWarning =
        `Frecuencia de muestreo ${this.sampleRate} Hz insuficiente para "${band.label}" ` +
        `(posible Bluetooth activo). Cambia a banda "Audible suave" o desconecta auriculares Bluetooth.`;
    } else {
      this.bandWarning = '';
    }
    return this.bandWarning;
  }

  setBand(bandId) {
    if (!BANDS[bandId]) return;
    this.bandId = bandId;
    if (this.running) {
      this._checkBandSupport();
      this.demod?.setBand(bandId);
      if (this.bandWarning) this._onLog('AVISO: ' + this.bandWarning);
    }
  }

  setChirpRatio(r) {
    this.chirpRatio = Number(r) || 5.0;
    this.demod?.setChirpRatio(this.chirpRatio);
  }

  setTxScale(scale) {
    const v = Number(scale);
    this.txScale = Number.isFinite(v) ? Math.max(0.25, Math.min(1.05, v)) : 1.0;
  }

  isChannelBusy() {
    if (!this.running) return false;
    if (this.tx || performance.now() < this.blankUntil) return true;
    return this.demod ? this.demod.isChannelBusy() : false;
  }

  async acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        this.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      // Silencioso en navegadores sin Wake Lock o batería crítica
    }
  }

  async releaseWakeLock() {
    try {
      await this.wakeLock?.release();
    } catch {
      // Ignorar
    } finally {
      this.wakeLock = null;
    }
  }

  async _playSamples(samples) {
    if (!this.running || !this.ctx) throw new Error('El micrófono debe estar activo antes de emitir.');
    if (this.tx) throw new Error('Transmisión en curso');
    if (this.ctx.state === 'suspended') await this.ctx.resume();

    this.tx = true;
    this.demod?.reset();

    const buf = this.ctx.createBuffer(1, samples.length, this.sampleRate);
    buf.copyToChannel(samples, 0);

    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);

    const durMs = (samples.length / this.sampleRate) * 1000;
    try {
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(guard);
          resolve();
        };
        const guard = setTimeout(finish, durMs + 250);
        src.onended = finish;
        src.start(this.ctx.currentTime + 0.03);
      });
    } finally {
      try { src.disconnect(); } catch { /* noop */ }
      this.blankUntil = performance.now() + 240;
      this.demod?.reset();
      this.tx = false;
    }
  }

  async sendFrame(symbols) {
    const band = BANDS[this.bandId] || BANDS.silenciosa;
    const amp = Math.min(0.95, (band.defaultAmp ?? 0.88) * this.txScale);
    const samples = synthesizeFrame(symbols, this.sampleRate, band, amp);
    await this._playSamples(samples);
  }

  async playProbe() {
    const band = BANDS[this.bandId] || BANDS.silenciosa;
    const amp = Math.min(0.95, (band.defaultAmp ?? 0.88) * this.txScale);
    const samples = synthesizeProbe(this.sampleRate, band, amp);
    await this._playSamples(samples);
  }

  async stop() {
    this.running = false;
    this.tx = false;
    await this.releaseWakeLock();
    try { this.captureNode?.disconnect(); } catch { /* noop */ }
    try { this.source?.disconnect(); } catch { /* noop */ }
    try { this.zeroGain?.disconnect(); } catch { /* noop */ }
    this.stream?.getTracks().forEach(t => t.stop());
    if (this.ctx && this.ctx.state !== 'closed') {
      try { await this.ctx.close(); } catch { /* noop */ }
    }
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.captureNode = null;
    this.zeroGain = null;
    this.demod = null;
  }
}
