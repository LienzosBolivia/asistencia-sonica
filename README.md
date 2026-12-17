# ONDA · Asistencia Sónica

Sistema de toma de asistencia escolar **sin internet** mediante ondas acústicas cooperativas (*mesh* epidémico por audio) con sincronización posterior a **Google Sheets** y exportación **CSV**.

## Cómo funciona

1. **Capa física de largo alcance y baja audibilidad (`dsp.js`, `audio-worklet.js`, `audio-engine.js`)**
   - Captura PCM continua por `AudioWorkletNode` (con *fallback* a `ScriptProcessorNode`) desactivando `echoCancellation`, `noiseSuppression` y `autoGainControl`.
   - **Preámbulo Chirp** de 220 ms con rampa Hann suave de 20 ms detectado mediante filtro adaptado analítico (*Overlap-Save* FFT I/Q) con bloqueo al camino directo para resistir reverberación de aula.
   - **Modulación 16-FSK con alternancia de sub-bandas** (pares/impares a 50 Hz, envolventes de 6 ms sin chasquidos y pre-énfasis en agudos) con demodulación **Goertzel con ventana Hann**, blanqueamiento espectral por portadora y reintento multi-offset temporal (`0, ±4, ±8 ms`).
   - **3 bandas seleccionables**:
     - `silenciosa` (**15.4–17.0 kHz**, predeterminada): casi imperceptible para la mayoría de personas, sin chasquidos audibles y apoyada en el rebote entre celulares cercanos.
     - `ultra` (**17.0–18.5 kHz**): completamente inaudible según el hardware de parlante/micrófono de los teléfonos.
     - `suave` (**1.4–3.0 kHz**): respaldo cálido y de volumen moderado para entornos ruidosos o micrófonos limitados a 16 kHz (ej. Bluetooth).

2. **Códec robusto (`codec.js`)**
   - Trama compacta de **20 bytes (40 símbolos de 4 bits, 1.69 s en aire)** para hasta **64 alumnos**.
   - Incluye `sessionId` (16 bits), `keyHash` (aislamiento de aulas cercanas), distancia en saltos `hop` (3 bits), bandera `isAck` (1 bit), máscara de 64 bits (`mask`), **CRC-16/CCITT-FALSE** y **Reed-Solomon `RS(20, 14)`** sobre `GF(256)` con decodificación de errores (hasta 3 bytes) y borrados por confianza (hasta 6 bytes).

3. **Protocolo epidémico cooperativo (`protocol.js`)**
   - **TDMA sincronizado de 3 fases por saltos (`hop % 3`)**: separa temporalmente las respuestas de saltos adyacentes para evitar colisiones de terminales ocultos entre el anfitrión y filas alejadas.
   - **Q-algorithm adaptativo + CSMA + Trickle**: cada celular detecta actividad y colisiones en su ranura, regula su probabilidad de envío, cede prioridad a compañeros aún no escuchados y suprime retransmisiones redundantes.
   - **Rebote bidireccional con confirmación real**: la ola capta IDs (`isAck = 0`) hacia adelante y hacia el anfitrión; únicamente el anfitrión emite `isAck = 1` para confirmar a los presentes, silenciando el aula al converger.

4. **Persistencia y Google Sheets (`db.js`, `Apps script.gs`)**
   - Almacena padrón y sesiones localmente en `IndexedDB`.
   - Mantiene compatibilidad exacta con `Apps script.gs` y exportación a CSV.
   - `sw.js` cachea todos los archivos en la raíz para operar 100 % offline; `piloto/` redirige automáticamente a la versión unificada limpiando cachés antiguas.

## Pruebas automatizadas

Requiere Node.js 22+:

```bash
node --test tests/*.test.mjs
```

Las pruebas verifican:
- `tests/codec.test.mjs`: CRC-16, round-trip, corrección de 1–3 bytes erróneos, hasta 6 borrados, errores + borrados y rechazo de tramas irrecuperables.
- `tests/dsp.test.mjs`: modulación/demodulación PCM en las 3 bandas, tasas `48/44.1/16 kHz`, ruido AWGN hasta `-2 dB` SNR, reverberación multi-trayecto, inclinación espectral `-12 dB`, ráfaga impulsiva mid-frame y cero falsos positivos.
- `tests/protocol.test.mjs`: simulador de aula con trama real `1.39 s`, colisiones y radio limitado (2 nodos, cadena lineal de 5 nodos / 4 saltos, aula de 25 alumnos en 5×5 filas con IDs continuos y dispersos, aislamiento por clave y confirmación estricta por `isAck`).
