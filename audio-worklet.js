// AudioWorkletProcessor ligero: acumula bloques PCM mono de 1024 muestras
// y los transfiere al hilo principal sin asignaciones extra en el camino crítico.
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._size = 1024;
    this._buf = new Float32Array(this._size);
    this._pos = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let i = 0;
    while (i < ch.length) {
      const n = Math.min(ch.length - i, this._size - this._pos);
      this._buf.set(ch.subarray(i, i + n), this._pos);
      this._pos += n;
      i += n;
      if (this._pos === this._size) {
        const out = this._buf;
        this.port.postMessage(out, [out.buffer]);
        this._buf = new Float32Array(this._size);
        this._pos = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);
