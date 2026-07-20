/* ================================================================
   Cine SFX Studio — Cinematic Sound Effect Designer
   All-client-side, Web Audio API based
   ================================================================ */

// ===================== UTILITIES =====================

const $ = id => document.getElementById(id);

class SeededRandom {
  constructor(seed) { this.s = seed | 0; }
  next() {
    this.s |= 0;
    this.s = this.s + 0x6D2B79F5 | 0;
    let t = Math.imul(this.s ^ this.s >>> 15, 1 | this.s);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  }
  range(min, max) { return min + this.next() * (max - min); }
}

function sliderToFreq(v) { return 20 * Math.pow(1000, v / 100); }
function freqToSlider(f) { return 100 * Math.log(f / 20) / Math.log(1000); }
function dbToLinear(db) { return Math.pow(10, db / 20); }
function formatFreq(f) {
  return f >= 1000 ? (f / 1000).toFixed(1) + ' kHz' : Math.round(f) + ' Hz';
}

function deepMerge(target, source) {
  const out = { ...target };
  for (const key of Object.keys(source)) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      out[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      out[key] = source[key];
    }
  }
  return out;
}

// ===================== DISTORTION CURVE =====================

function makeDistortionCurve(amount) {
  const k = amount * 100;
  const n = 44100;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = ((3 + k) * x * 20 * (Math.PI / 180)) / (Math.PI + k * Math.abs(x));
  }
  return curve;
}

// ===================== MODE STATE =====================

let currentMode = 'whoosh'; // 'whoosh', 'impact', or 'braam'

// ===================== WAV ENCODER =====================

function writeString(view, offset, str) {
  for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
}

function encodeWAV(audioBuffer, bitDepth = 16) {
  const numCh = audioBuffer.numberOfChannels;
  const sr = audioBuffer.sampleRate;
  const len = audioBuffer.length;
  const bps = bitDepth / 8;
  const blockAlign = numCh * bps;
  const dataSize = len * blockAlign;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);

  writeString(v, 0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  writeString(v, 8, 'WAVE');
  writeString(v, 12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, bitDepth === 32 ? 3 : 1, true); // 3 = float, 1 = PCM
  v.setUint16(22, numCh, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bitDepth, true);
  writeString(v, 36, 'data');
  v.setUint32(40, dataSize, true);

  const channels = [];
  for (let c = 0; c < numCh; c++) channels.push(audioBuffer.getChannelData(c));

  let off = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      if (bitDepth === 16) {
        v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
      } else {
        v.setFloat32(off, s, true);
      }
      off += bps;
    }
  }
  return buf;
}

// ===================== PROCEDURAL IR GENERATOR =====================

const IR_CACHE = {};

function generateIRBuffer(ctx, type) {
  const key = type + '_' + ctx.sampleRate;
  if (IR_CACHE[key]) {
    // Clone data into new buffer for this context
    const cached = IR_CACHE[key];
    const buf = ctx.createBuffer(2, cached.length, ctx.sampleRate);
    buf.getChannelData(0).set(cached.left);
    buf.getChannelData(1).set(cached.right);
    return buf;
  }

  const sr = ctx.sampleRate;
  let duration, decayRate;
  switch (type) {
    case 'room':  duration = 0.6; decayRate = 10; break;
    case 'hall':  duration = 1.4; decayRate = 3;  break;
    case 'plate': duration = 1.0; decayRate = 6;  break;
    default:      duration = 0.6; decayRate = 10;
  }

  const length = Math.ceil(duration * sr);
  const buf = ctx.createBuffer(2, length, sr);
  const left = buf.getChannelData(0);
  const right = buf.getChannelData(1);
  const rng = new SeededRandom(42 + type.charCodeAt(0));

  for (let i = 0; i < length; i++) {
    const t = i / sr;
    const env = Math.exp(-decayRate * t);
    left[i]  = (rng.next() * 2 - 1) * env;
    right[i] = (rng.next() * 2 - 1) * env;
  }

  // Smooth for character (lowpass via averaging)
  const passes = type === 'plate' ? 1 : type === 'hall' ? 4 : 2;
  for (let p = 0; p < passes; p++) {
    for (let i = 1; i < length - 1; i++) {
      left[i]  = (left[i - 1] + left[i] * 2 + left[i + 1]) / 4;
      right[i] = (right[i - 1] + right[i] * 2 + right[i + 1]) / 4;
    }
  }

  // Add early reflections for room/hall
  if (type === 'room' || type === 'hall') {
    const numReflections = type === 'room' ? 8 : 12;
    for (let r = 0; r < numReflections; r++) {
      const delay = Math.floor(rng.range(0.005, duration * 0.3) * sr);
      const gain = rng.range(0.1, 0.4) * Math.exp(-delay / sr * decayRate * 0.5);
      if (delay < length) {
        left[delay]  += gain * (rng.next() > 0.5 ? 1 : -1);
        right[delay] += gain * (rng.next() > 0.5 ? 1 : -1);
      }
    }
  }

  // Cache the raw data
  IR_CACHE[key] = { left: new Float32Array(left), right: new Float32Array(right), length };
  return buf;
}

function getReverbTailDuration(type) {
  switch (type) {
    case 'room':  return 0.6;
    case 'hall':  return 1.4;
    case 'plate': return 1.0;
    default: return 0.6;
  }
}

// ===================== PINK NOISE =====================

function fillPinkNoise(data, rng) {
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < data.length; i++) {
    const w = rng.next() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
}

function createNoiseBuffer(ctx, type, duration, seed, stereoWidth) {
  const length = Math.ceil(duration * ctx.sampleRate);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  const L = buffer.getChannelData(0);
  const R = buffer.getChannelData(1);
  const rng1 = new SeededRandom(seed);
  const rng2 = new SeededRandom(seed + 7919);

  if (type === 'pink') {
    const pL = new Float32Array(length);
    const pR = new Float32Array(length);
    fillPinkNoise(pL, rng1);
    fillPinkNoise(pR, rng2);
    for (let i = 0; i < length; i++) {
      L[i] = pL[i];
      R[i] = pL[i] * (1 - stereoWidth) + pR[i] * stereoWidth;
    }
  } else {
    for (let i = 0; i < length; i++) {
      const s1 = rng1.next() * 2 - 1;
      const s2 = rng2.next() * 2 - 1;
      L[i] = s1;
      R[i] = s1 * (1 - stereoWidth) + s2 * stereoWidth;
    }
  }
  return buffer;
}

// ===================== AUTOMATION HELPERS =====================

function scheduleCurve(param, startVal, endVal, startTime, duration, curveType) {
  if (curveType === 's-curve') {
    const N = 128;
    const curve = new Float32Array(N);
    const s0 = 1 / (1 + Math.exp(5));
    const s1 = 1 / (1 + Math.exp(-5));
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1);
      const sig = 1 / (1 + Math.exp(-10 * (t - 0.5)));
      const norm = (sig - s0) / (s1 - s0);
      curve[i] = startVal + (endVal - startVal) * norm;
    }
    param.setValueCurveAtTime(curve, startTime, duration);
  } else if (curveType === 'exponential') {
    // exponentialRamp requires values > 0
    const safeStart = Math.max(startVal, 0.001);
    const safeEnd   = Math.max(endVal, 0.001);
    param.setValueAtTime(safeStart, startTime);
    param.exponentialRampToValueAtTime(safeEnd, startTime + duration);
  } else {
    // linear — supports any values including negatives (e.g. pan)
    param.setValueAtTime(startVal, startTime);
    param.linearRampToValueAtTime(endVal, startTime + duration);
  }
}

function scheduleEnvelope(gainParam, peakGain, atk, hold, dec, startTime) {
  gainParam.setValueAtTime(0.0001, startTime);
  gainParam.linearRampToValueAtTime(peakGain, startTime + atk);
  if (hold > 0.001) {
    gainParam.setValueAtTime(peakGain, startTime + atk + hold);
  }
  gainParam.linearRampToValueAtTime(0.0001, startTime + atk + hold + dec);
}

// ===================== DEFAULT PARAMS =====================

const DEFAULT_PARAMS = {
  duration: 0.5,
  seed: 12345,
  noise: {
    enabled: true,
    type: 'white',
    gain: 0.7,
    attack: 0.05,
    hold: 0.1,
    decay: 0.35,
    filterType: 'bandpass',
    filterFreqStart: 500,
    filterFreqEnd: 4000,
    filterQ: 2.0,
    filterCurve: 'exponential',
  },
  tonal: {
    enabled: false,
    waveform: 'sine',
    gain: 0.25,
    pitchStart: 800,
    pitchEnd: 200,
    pitchCurve: 'exponential',
    attack: 0.02,
    hold: 0.05,
    decay: 0.4,
    filterType: 'lowpass',
    filterFreq: 3000,
    filterQ: 0.7,
  },
  stereo: {
    width: 0.5,
    panStart: 0,
    panEnd: 0,
  },
  reverb: {
    enabled: false,
    type: 'room',
    mix: 0.25,
  },
  master: {
    gain: 0.8,
    limiterEnabled: true,
    ceiling: -1.0,
  },
};

// ===================== IMPACT DEFAULT PARAMS =====================

const IMPACT_DEFAULT_PARAMS = {
  duration: 0.15,
  seed: 42000,
  transient: {
    enabled: true,
    type: 'click',
    gain: 0.9,
    attack: 0.001,
    decay: 0.015,
    filterFreq: 4500,
  },
  noiseBurst: {
    enabled: true,
    type: 'white',
    gain: 0.5,
    attack: 0.001,
    decay: 0.05,
    filterType: 'bandpass',
    filterFreq: 2000,
    filterQ: 2.0,
  },
  body: {
    enabled: true,
    waveform: 'sine',
    gain: 0.6,
    pitch: 200,
    pitchEnd: 80,
    attack: 0.001,
    decay: 0.1,
    filterFreq: 1500,
  },
  sub: {
    enabled: false,
    waveform: 'sine',
    gain: 0.4,
    pitch: 50,
    pitchEnd: 30,
    attack: 0.005,
    decay: 0.3,
  },
  distortion: {
    enabled: false,
    amount: 0.3,
    tone: 3000,
  },
  filter: {
    enabled: false,
    type: 'lowpass',
    freqStart: 8000,
    freqEnd: 2000,
    Q: 1.0,
  },
  reverb: {
    enabled: false,
    type: 'room',
    mix: 0.15,
  },
  master: {
    gain: 0.8,
    limiterEnabled: true,
    ceiling: -1.0,
  },
};

// ===================== PRESETS =====================

const PRESETS = [
  {
    name: 'Fast UI Swipe',
    tags: ['ui', 'short', 'bright'],
    params: {
      duration: 0.25,
      seed: 1001,
      noise: { enabled: true, type: 'white', gain: 0.85, attack: 0.01, hold: 0.03, decay: 0.21, filterType: 'bandpass', filterFreqStart: 1200, filterFreqEnd: 8000, filterQ: 2.0, filterCurve: 'exponential' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.15, pitchStart: 2000, pitchEnd: 4000, pitchCurve: 'exponential', attack: 0.01, hold: 0.02, decay: 0.22, filterType: 'lowpass', filterFreq: 8000, filterQ: 0.5 },
      stereo: { width: 0.3, panStart: -0.4, panEnd: 0.4 },
      reverb: { enabled: false, type: 'room', mix: 0.1 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Slow UI Transition',
    tags: ['ui', 'medium', 'smooth'],
    params: {
      duration: 0.6,
      seed: 1002,
      noise: { enabled: true, type: 'white', gain: 0.6, attack: 0.08, hold: 0.15, decay: 0.37, filterType: 'bandpass', filterFreqStart: 600, filterFreqEnd: 5000, filterQ: 1.5, filterCurve: 'linear' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.15, pitchStart: 600, pitchEnd: 1200, pitchCurve: 'linear', attack: 0.06, hold: 0.1, decay: 0.44, filterType: 'lowpass', filterFreq: 4000, filterQ: 0.5 },
      stereo: { width: 0.4, panStart: -0.2, panEnd: 0.2 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Soft Atmospheric',
    tags: ['airy', 'soft', 'ambient'],
    params: {
      duration: 1.0,
      seed: 1003,
      noise: { enabled: true, type: 'pink', gain: 0.5, attack: 0.15, hold: 0.3, decay: 0.55, filterType: 'bandpass', filterFreqStart: 400, filterFreqEnd: 3000, filterQ: 0.8, filterCurve: 's-curve' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.1, pitchStart: 400, pitchEnd: 600, pitchCurve: 'linear', attack: 0.1, hold: 0.2, decay: 0.7, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.5 },
      stereo: { width: 0.7, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cinematic Riser',
    tags: ['cinematic', 'riser', 'long'],
    params: {
      duration: 2.0,
      seed: 2001,
      noise: { enabled: true, type: 'white', gain: 0.6, attack: 0.8, hold: 0.4, decay: 0.8, filterType: 'bandpass', filterFreqStart: 200, filterFreqEnd: 8000, filterQ: 1.5, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.2, pitchStart: 100, pitchEnd: 1200, pitchCurve: 'exponential', attack: 0.6, hold: 0.5, decay: 0.9, filterType: 'lowpass', filterFreq: 6000, filterQ: 1.0 },
      stereo: { width: 0.6, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Epic Riser',
    tags: ['cinematic', 'riser', 'heavy', 'long'],
    params: {
      duration: 3.0,
      seed: 2002,
      noise: { enabled: true, type: 'white', gain: 0.7, attack: 1.5, hold: 0.5, decay: 1.0, filterType: 'bandpass', filterFreqStart: 100, filterFreqEnd: 12000, filterQ: 1.2, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.3, pitchStart: 60, pitchEnd: 2000, pitchCurve: 's-curve', attack: 1.0, hold: 0.8, decay: 1.2, filterType: 'lowpass', filterFreq: 8000, filterQ: 1.5 },
      stereo: { width: 0.9, panStart: -0.3, panEnd: 0.3 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Quick Drop',
    tags: ['drop', 'short', 'punchy'],
    params: {
      duration: 0.3,
      seed: 3001,
      noise: { enabled: true, type: 'white', gain: 0.75, attack: 0.01, hold: 0.04, decay: 0.25, filterType: 'bandpass', filterFreqStart: 6000, filterFreqEnd: 300, filterQ: 2.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.3, pitchStart: 1500, pitchEnd: 80, pitchCurve: 'exponential', attack: 0.01, hold: 0.02, decay: 0.27, filterType: 'lowpass', filterFreq: 5000, filterQ: 0.7 },
      stereo: { width: 0.3, panStart: 0, panEnd: 0 },
      reverb: { enabled: false, type: 'room', mix: 0.15 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Heavy Drop',
    tags: ['drop', 'heavy', 'cinematic'],
    params: {
      duration: 0.8,
      seed: 3002,
      noise: { enabled: true, type: 'white', gain: 0.65, attack: 0.02, hold: 0.1, decay: 0.68, filterType: 'lowpass', filterFreqStart: 8000, filterFreqEnd: 150, filterQ: 1.5, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.4, pitchStart: 800, pitchEnd: 40, pitchCurve: 'exponential', attack: 0.02, hold: 0.08, decay: 0.7, filterType: 'lowpass', filterFreq: 3000, filterQ: 1.0 },
      stereo: { width: 0.5, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Flyby Pass-by',
    tags: ['flyby', 'doppler', 'medium'],
    params: {
      duration: 1.0,
      seed: 4001,
      noise: { enabled: true, type: 'white', gain: 0.7, attack: 0.15, hold: 0.2, decay: 0.65, filterType: 'bandpass', filterFreqStart: 600, filterFreqEnd: 3000, filterQ: 2.5, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.2, pitchStart: 600, pitchEnd: 250, pitchCurve: 's-curve', attack: 0.1, hold: 0.25, decay: 0.65, filterType: 'lowpass', filterFreq: 4000, filterQ: 0.8 },
      stereo: { width: 0.6, panStart: -1.0, panEnd: 1.0 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Jet Flyby',
    tags: ['flyby', 'heavy', 'sci-fi'],
    params: {
      duration: 1.5,
      seed: 4002,
      noise: { enabled: true, type: 'white', gain: 0.8, attack: 0.2, hold: 0.3, decay: 1.0, filterType: 'bandpass', filterFreqStart: 300, filterFreqEnd: 6000, filterQ: 3.0, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.25, pitchStart: 400, pitchEnd: 150, pitchCurve: 's-curve', attack: 0.15, hold: 0.35, decay: 1.0, filterType: 'lowpass', filterFreq: 5000, filterQ: 1.2 },
      stereo: { width: 0.8, panStart: -1.0, panEnd: 1.0 },
      reverb: { enabled: true, type: 'hall', mix: 0.25 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Impact Whoosh',
    tags: ['impact', 'short', 'punchy'],
    params: {
      duration: 0.4,
      seed: 5001,
      noise: { enabled: true, type: 'white', gain: 0.9, attack: 0.005, hold: 0.02, decay: 0.375, filterType: 'bandpass', filterFreqStart: 2000, filterFreqEnd: 800, filterQ: 1.5, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.35, pitchStart: 400, pitchEnd: 60, pitchCurve: 'exponential', attack: 0.005, hold: 0.01, decay: 0.385, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.7 },
      stereo: { width: 0.4, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Airy Whoosh',
    tags: ['airy', 'soft', 'medium'],
    params: {
      duration: 0.7,
      seed: 6001,
      noise: { enabled: true, type: 'pink', gain: 0.55, attack: 0.08, hold: 0.15, decay: 0.47, filterType: 'highpass', filterFreqStart: 2000, filterFreqEnd: 6000, filterQ: 0.7, filterCurve: 'linear' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.1, pitchStart: 3000, pitchEnd: 5000, pitchCurve: 'linear', attack: 0.05, hold: 0.1, decay: 0.55, filterType: 'lowpass', filterFreq: 8000, filterQ: 0.5 },
      stereo: { width: 0.8, panStart: -0.2, panEnd: 0.2 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Dark Whoosh',
    tags: ['dark', 'heavy', 'cinematic'],
    params: {
      duration: 0.6,
      seed: 6002,
      noise: { enabled: true, type: 'pink', gain: 0.7, attack: 0.04, hold: 0.1, decay: 0.46, filterType: 'lowpass', filterFreqStart: 2000, filterFreqEnd: 400, filterQ: 1.5, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.3, pitchStart: 200, pitchEnd: 50, pitchCurve: 'exponential', attack: 0.03, hold: 0.08, decay: 0.49, filterType: 'lowpass', filterFreq: 1500, filterQ: 1.0 },
      stereo: { width: 0.5, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'room', mix: 0.25 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sci-Fi Sweep',
    tags: ['sci-fi', 'tonal', 'medium'],
    params: {
      duration: 1.0,
      seed: 7001,
      noise: { enabled: true, type: 'white', gain: 0.35, attack: 0.1, hold: 0.25, decay: 0.65, filterType: 'bandpass', filterFreqStart: 1000, filterFreqEnd: 8000, filterQ: 3.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.35, pitchStart: 150, pitchEnd: 3000, pitchCurve: 'exponential', attack: 0.08, hold: 0.2, decay: 0.72, filterType: 'lowpass', filterFreq: 10000, filterQ: 2.0 },
      stereo: { width: 0.7, panStart: -0.6, panEnd: 0.6 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Digital Glitch',
    tags: ['sci-fi', 'short', 'harsh'],
    params: {
      duration: 0.3,
      seed: 7002,
      noise: { enabled: true, type: 'white', gain: 0.7, attack: 0.005, hold: 0.05, decay: 0.245, filterType: 'bandpass', filterFreqStart: 3000, filterFreqEnd: 10000, filterQ: 8.0, filterCurve: 'linear' },
      tonal: { enabled: true, waveform: 'square', gain: 0.2, pitchStart: 2000, pitchEnd: 6000, pitchCurve: 'linear', attack: 0.005, hold: 0.03, decay: 0.265, filterType: 'lowpass', filterFreq: 12000, filterQ: 3.0 },
      stereo: { width: 0.9, panStart: 0.5, panEnd: -0.5 },
      reverb: { enabled: false, type: 'plate', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Thunder Swoosh',
    tags: ['cinematic', 'dark', 'heavy'],
    params: {
      duration: 1.2,
      seed: 8001,
      noise: { enabled: true, type: 'pink', gain: 0.8, attack: 0.03, hold: 0.15, decay: 1.02, filterType: 'lowpass', filterFreqStart: 3000, filterFreqEnd: 200, filterQ: 1.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.25, pitchStart: 300, pitchEnd: 40, pitchCurve: 'exponential', attack: 0.02, hold: 0.1, decay: 1.08, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.7 },
      stereo: { width: 0.7, panStart: 0.3, panEnd: -0.3 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Long Cinematic Swell',
    tags: ['cinematic', 'long', 'riser'],
    params: {
      duration: 4.0,
      seed: 8002,
      noise: { enabled: true, type: 'pink', gain: 0.55, attack: 2.0, hold: 0.8, decay: 1.2, filterType: 'bandpass', filterFreqStart: 150, filterFreqEnd: 6000, filterQ: 1.0, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'triangle', gain: 0.2, pitchStart: 80, pitchEnd: 800, pitchCurve: 's-curve', attack: 1.5, hold: 1.0, decay: 1.5, filterType: 'lowpass', filterFreq: 5000, filterQ: 0.8 },
      stereo: { width: 0.8, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Wind Gust',
    tags: ['airy', 'medium', 'natural'],
    params: {
      duration: 1.5,
      seed: 9001,
      noise: { enabled: true, type: 'pink', gain: 0.65, attack: 0.3, hold: 0.4, decay: 0.8, filterType: 'bandpass', filterFreqStart: 300, filterFreqEnd: 2500, filterQ: 0.8, filterCurve: 's-curve' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.05, pitchStart: 200, pitchEnd: 400, pitchCurve: 'linear', attack: 0.2, hold: 0.3, decay: 1.0, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.5 },
      stereo: { width: 0.9, panStart: -0.6, panEnd: 0.4 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },

  // ── Elegant Airy Whooshes ──

  {
    name: 'Silk Glide',
    tags: ['airy', 'elegant', 'smooth'],
    params: {
      duration: 0.6,
      seed: 10001,
      noise: { enabled: true, type: 'pink', gain: 0.5, attack: 0.08, hold: 0.15, decay: 0.37, filterType: 'bandpass', filterFreqStart: 800, filterFreqEnd: 4500, filterQ: 0.6, filterCurve: 'linear' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.08, pitchStart: 600, pitchEnd: 900, pitchCurve: 'linear', attack: 0.06, hold: 0.12, decay: 0.42, filterType: 'lowpass', filterFreq: 3000, filterQ: 0.4 },
      stereo: { width: 0.6, panStart: -0.15, panEnd: 0.15 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Morning Breeze',
    tags: ['airy', 'elegant', 'soft'],
    params: {
      duration: 1.2,
      seed: 10002,
      noise: { enabled: true, type: 'pink', gain: 0.45, attack: 0.2, hold: 0.35, decay: 0.65, filterType: 'bandpass', filterFreqStart: 500, filterFreqEnd: 3000, filterQ: 0.5, filterCurve: 's-curve' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.05, pitchStart: 400, pitchEnd: 600, pitchCurve: 'linear', attack: 0.15, hold: 0.25, decay: 0.8, filterType: 'lowpass', filterFreq: 2500, filterQ: 0.4 },
      stereo: { width: 0.75, panStart: -0.2, panEnd: 0.25 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.65, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Feather Swoop',
    tags: ['airy', 'elegant', 'short'],
    params: {
      duration: 0.35,
      seed: 10003,
      noise: { enabled: true, type: 'pink', gain: 0.55, attack: 0.02, hold: 0.06, decay: 0.27, filterType: 'bandpass', filterFreqStart: 1500, filterFreqEnd: 5000, filterQ: 0.7, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.06, pitchStart: 800, pitchEnd: 1400, pitchCurve: 'exponential', attack: 0.02, hold: 0.04, decay: 0.29, filterType: 'lowpass', filterFreq: 5000, filterQ: 0.3 },
      stereo: { width: 0.5, panStart: -0.3, panEnd: 0.3 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Gentle Drift',
    tags: ['airy', 'elegant', 'medium'],
    params: {
      duration: 1.8,
      seed: 10004,
      noise: { enabled: true, type: 'pink', gain: 0.4, attack: 0.35, hold: 0.5, decay: 0.95, filterType: 'bandpass', filterFreqStart: 400, filterFreqEnd: 2200, filterQ: 0.5, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.06, pitchStart: 300, pitchEnd: 500, pitchCurve: 's-curve', attack: 0.3, hold: 0.4, decay: 1.1, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.3 },
      stereo: { width: 0.8, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.6, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Whisper Pass',
    tags: ['airy', 'elegant', 'soft'],
    params: {
      duration: 0.5,
      seed: 10005,
      noise: { enabled: true, type: 'pink', gain: 0.4, attack: 0.05, hold: 0.1, decay: 0.35, filterType: 'highpass', filterFreqStart: 2500, filterFreqEnd: 5500, filterQ: 0.4, filterCurve: 'linear' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.04, pitchStart: 1200, pitchEnd: 1800, pitchCurve: 'linear', attack: 0.04, hold: 0.08, decay: 0.38, filterType: 'lowpass', filterFreq: 6000, filterQ: 0.3 },
      stereo: { width: 0.65, panStart: -0.4, panEnd: 0.4 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cloud Sweep',
    tags: ['airy', 'elegant', 'long'],
    params: {
      duration: 2.5,
      seed: 10006,
      noise: { enabled: true, type: 'pink', gain: 0.42, attack: 0.5, hold: 0.7, decay: 1.3, filterType: 'bandpass', filterFreqStart: 350, filterFreqEnd: 2800, filterQ: 0.6, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.05, pitchStart: 250, pitchEnd: 450, pitchCurve: 's-curve', attack: 0.4, hold: 0.6, decay: 1.5, filterType: 'lowpass', filterFreq: 2200, filterQ: 0.3 },
      stereo: { width: 0.85, panStart: -0.1, panEnd: 0.1 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.6, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Satin Flutter',
    tags: ['airy', 'elegant', 'short'],
    params: {
      duration: 0.3,
      seed: 10007,
      noise: { enabled: true, type: 'pink', gain: 0.55, attack: 0.015, hold: 0.05, decay: 0.235, filterType: 'bandpass', filterFreqStart: 2000, filterFreqEnd: 6000, filterQ: 0.8, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'triangle', gain: 0.06, pitchStart: 1000, pitchEnd: 1600, pitchCurve: 'exponential', attack: 0.01, hold: 0.04, decay: 0.25, filterType: 'lowpass', filterFreq: 5500, filterQ: 0.4 },
      stereo: { width: 0.5, panStart: 0.3, panEnd: -0.3 },
      reverb: { enabled: true, type: 'room', mix: 0.18 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Meadow Sigh',
    tags: ['airy', 'elegant', 'natural'],
    params: {
      duration: 1.0,
      seed: 10008,
      noise: { enabled: true, type: 'pink', gain: 0.48, attack: 0.12, hold: 0.25, decay: 0.63, filterType: 'bandpass', filterFreqStart: 600, filterFreqEnd: 2800, filterQ: 0.5, filterCurve: 'linear' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.04, pitchStart: 350, pitchEnd: 500, pitchCurve: 'linear', attack: 0.1, hold: 0.2, decay: 0.7, filterType: 'lowpass', filterFreq: 2500, filterQ: 0.3 },
      stereo: { width: 0.7, panStart: -0.25, panEnd: 0.2 },
      reverb: { enabled: true, type: 'room', mix: 0.22 },
      master: { gain: 0.68, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Petal Cascade',
    tags: ['airy', 'elegant', 'medium'],
    params: {
      duration: 0.8,
      seed: 10009,
      noise: { enabled: true, type: 'pink', gain: 0.5, attack: 0.06, hold: 0.18, decay: 0.56, filterType: 'bandpass', filterFreqStart: 1000, filterFreqEnd: 4200, filterQ: 0.7, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.07, pitchStart: 700, pitchEnd: 1100, pitchCurve: 'linear', attack: 0.05, hold: 0.14, decay: 0.61, filterType: 'lowpass', filterFreq: 3500, filterQ: 0.4 },
      stereo: { width: 0.6, panStart: -0.2, panEnd: 0.2 },
      reverb: { enabled: true, type: 'plate', mix: 0.28 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Ivory Slide',
    tags: ['airy', 'elegant', 'smooth'],
    params: {
      duration: 0.45,
      seed: 10010,
      noise: { enabled: true, type: 'pink', gain: 0.52, attack: 0.03, hold: 0.08, decay: 0.34, filterType: 'bandpass', filterFreqStart: 1800, filterFreqEnd: 5500, filterQ: 0.6, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.07, pitchStart: 900, pitchEnd: 1300, pitchCurve: 'exponential', attack: 0.025, hold: 0.06, decay: 0.365, filterType: 'lowpass', filterFreq: 4500, filterQ: 0.3 },
      stereo: { width: 0.55, panStart: -0.15, panEnd: 0.15 },
      reverb: { enabled: true, type: 'plate', mix: 0.22 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Linen Rustle',
    tags: ['airy', 'elegant', 'short'],
    params: {
      duration: 0.25,
      seed: 10011,
      noise: { enabled: true, type: 'pink', gain: 0.58, attack: 0.01, hold: 0.04, decay: 0.2, filterType: 'highpass', filterFreqStart: 3000, filterFreqEnd: 7000, filterQ: 0.5, filterCurve: 'exponential' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.03, pitchStart: 1500, pitchEnd: 2200, pitchCurve: 'linear', attack: 0.01, hold: 0.03, decay: 0.21, filterType: 'lowpass', filterFreq: 7000, filterQ: 0.3 },
      stereo: { width: 0.45, panStart: 0.2, panEnd: -0.2 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Velvet Rise',
    tags: ['airy', 'elegant', 'riser'],
    params: {
      duration: 1.5,
      seed: 10012,
      noise: { enabled: true, type: 'pink', gain: 0.45, attack: 0.6, hold: 0.35, decay: 0.55, filterType: 'bandpass', filterFreqStart: 300, filterFreqEnd: 3500, filterQ: 0.6, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.08, pitchStart: 200, pitchEnd: 700, pitchCurve: 'exponential', attack: 0.5, hold: 0.3, decay: 0.7, filterType: 'lowpass', filterFreq: 3000, filterQ: 0.4 },
      stereo: { width: 0.7, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.32 },
      master: { gain: 0.65, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Gossamer Trail',
    tags: ['airy', 'elegant', 'long'],
    params: {
      duration: 2.0,
      seed: 10013,
      noise: { enabled: true, type: 'pink', gain: 0.38, attack: 0.4, hold: 0.5, decay: 1.1, filterType: 'bandpass', filterFreqStart: 500, filterFreqEnd: 2500, filterQ: 0.4, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'triangle', gain: 0.05, pitchStart: 350, pitchEnd: 550, pitchCurve: 's-curve', attack: 0.35, hold: 0.45, decay: 1.2, filterType: 'lowpass', filterFreq: 2200, filterQ: 0.3 },
      stereo: { width: 0.85, panStart: -0.1, panEnd: 0.15 },
      reverb: { enabled: true, type: 'hall', mix: 0.38 },
      master: { gain: 0.6, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Porcelain Swipe',
    tags: ['airy', 'elegant', 'bright'],
    params: {
      duration: 0.4,
      seed: 10014,
      noise: { enabled: true, type: 'pink', gain: 0.5, attack: 0.02, hold: 0.07, decay: 0.31, filterType: 'bandpass', filterFreqStart: 2500, filterFreqEnd: 7000, filterQ: 0.6, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.06, pitchStart: 1200, pitchEnd: 2000, pitchCurve: 'exponential', attack: 0.015, hold: 0.05, decay: 0.335, filterType: 'lowpass', filterFreq: 6000, filterQ: 0.3 },
      stereo: { width: 0.5, panStart: -0.35, panEnd: 0.35 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.76, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Calm Exhale',
    tags: ['airy', 'elegant', 'soft'],
    params: {
      duration: 0.9,
      seed: 10015,
      noise: { enabled: true, type: 'pink', gain: 0.42, attack: 0.1, hold: 0.2, decay: 0.6, filterType: 'bandpass', filterFreqStart: 600, filterFreqEnd: 2200, filterQ: 0.4, filterCurve: 'linear' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.04, pitchStart: 500, pitchEnd: 700, pitchCurve: 'linear', attack: 0.08, hold: 0.15, decay: 0.67, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.3 },
      stereo: { width: 0.7, panStart: 0.1, panEnd: -0.1 },
      reverb: { enabled: true, type: 'room', mix: 0.25 },
      master: { gain: 0.68, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Aurora Wash',
    tags: ['airy', 'elegant', 'long'],
    params: {
      duration: 3.0,
      seed: 10016,
      noise: { enabled: true, type: 'pink', gain: 0.38, attack: 0.8, hold: 0.8, decay: 1.4, filterType: 'bandpass', filterFreqStart: 250, filterFreqEnd: 2000, filterQ: 0.5, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.05, pitchStart: 200, pitchEnd: 380, pitchCurve: 's-curve', attack: 0.7, hold: 0.7, decay: 1.6, filterType: 'lowpass', filterFreq: 1800, filterQ: 0.3 },
      stereo: { width: 0.9, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.42 },
      master: { gain: 0.58, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Ribbon Curl',
    tags: ['airy', 'elegant', 'medium'],
    params: {
      duration: 0.7,
      seed: 10017,
      noise: { enabled: true, type: 'pink', gain: 0.52, attack: 0.04, hold: 0.15, decay: 0.51, filterType: 'bandpass', filterFreqStart: 900, filterFreqEnd: 3800, filterQ: 0.7, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.07, pitchStart: 650, pitchEnd: 1050, pitchCurve: 's-curve', attack: 0.035, hold: 0.12, decay: 0.545, filterType: 'lowpass', filterFreq: 3200, filterQ: 0.4 },
      stereo: { width: 0.55, panStart: -0.3, panEnd: 0.25 },
      reverb: { enabled: true, type: 'plate', mix: 0.24 },
      master: { gain: 0.73, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Pearl Shimmer',
    tags: ['airy', 'elegant', 'bright'],
    params: {
      duration: 0.55,
      seed: 10018,
      noise: { enabled: true, type: 'pink', gain: 0.48, attack: 0.03, hold: 0.1, decay: 0.42, filterType: 'highpass', filterFreqStart: 3500, filterFreqEnd: 6500, filterQ: 0.5, filterCurve: 'linear' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.06, pitchStart: 1100, pitchEnd: 1700, pitchCurve: 'linear', attack: 0.025, hold: 0.08, decay: 0.445, filterType: 'lowpass', filterFreq: 5500, filterQ: 0.3 },
      stereo: { width: 0.6, panStart: -0.15, panEnd: 0.2 },
      reverb: { enabled: true, type: 'plate', mix: 0.26 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Mist Bloom',
    tags: ['airy', 'elegant', 'natural'],
    params: {
      duration: 1.3,
      seed: 10019,
      noise: { enabled: true, type: 'pink', gain: 0.43, attack: 0.2, hold: 0.3, decay: 0.8, filterType: 'bandpass', filterFreqStart: 450, filterFreqEnd: 2600, filterQ: 0.5, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'triangle', gain: 0.05, pitchStart: 400, pitchEnd: 620, pitchCurve: 'linear', attack: 0.18, hold: 0.25, decay: 0.87, filterType: 'lowpass', filterFreq: 2400, filterQ: 0.3 },
      stereo: { width: 0.75, panStart: 0.15, panEnd: -0.1 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.65, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Dewdrop Glide',
    tags: ['airy', 'elegant', 'smooth'],
    params: {
      duration: 0.65,
      seed: 10020,
      noise: { enabled: true, type: 'pink', gain: 0.47, attack: 0.05, hold: 0.12, decay: 0.48, filterType: 'bandpass', filterFreqStart: 1100, filterFreqEnd: 4000, filterQ: 0.6, filterCurve: 'linear' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.07, pitchStart: 750, pitchEnd: 1150, pitchCurve: 'linear', attack: 0.04, hold: 0.1, decay: 0.51, filterType: 'lowpass', filterFreq: 3500, filterQ: 0.35 },
      stereo: { width: 0.6, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'plate', mix: 0.22 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },

  // ── Additional Whoosh Presets ──

  {
    name: 'Neon Streak',
    tags: ['sci-fi', 'bright', 'short'],
    params: {
      duration: 0.35,
      seed: 11001,
      noise: { enabled: true, type: 'white', gain: 0.65, attack: 0.015, hold: 0.06, decay: 0.275, filterType: 'bandpass', filterFreqStart: 2500, filterFreqEnd: 9000, filterQ: 3.5, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.2, pitchStart: 1500, pitchEnd: 4500, pitchCurve: 'exponential', attack: 0.01, hold: 0.05, decay: 0.29, filterType: 'lowpass', filterFreq: 8000, filterQ: 2.0 },
      stereo: { width: 0.65, panStart: -0.5, panEnd: 0.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.18 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Submarine Ping',
    tags: ['tonal', 'dark', 'medium'],
    params: {
      duration: 0.8,
      seed: 11002,
      noise: { enabled: true, type: 'pink', gain: 0.3, attack: 0.06, hold: 0.2, decay: 0.54, filterType: 'lowpass', filterFreqStart: 1200, filterFreqEnd: 400, filterQ: 1.5, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.35, pitchStart: 350, pitchEnd: 120, pitchCurve: 'exponential', attack: 0.02, hold: 0.15, decay: 0.63, filterType: 'lowpass', filterFreq: 1500, filterQ: 1.2 },
      stereo: { width: 0.4, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Blade Slash',
    tags: ['impact', 'short', 'harsh'],
    params: {
      duration: 0.2,
      seed: 11003,
      noise: { enabled: true, type: 'white', gain: 0.85, attack: 0.003, hold: 0.02, decay: 0.177, filterType: 'bandpass', filterFreqStart: 3000, filterFreqEnd: 8000, filterQ: 4.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.15, pitchStart: 1200, pitchEnd: 3500, pitchCurve: 'exponential', attack: 0.003, hold: 0.015, decay: 0.182, filterType: 'lowpass', filterFreq: 7000, filterQ: 1.5 },
      stereo: { width: 0.5, panStart: -0.7, panEnd: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.1 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Ocean Swell',
    tags: ['airy', 'natural', 'long'],
    params: {
      duration: 3.5,
      seed: 11004,
      noise: { enabled: true, type: 'pink', gain: 0.5, attack: 1.0, hold: 0.8, decay: 1.7, filterType: 'bandpass', filterFreqStart: 200, filterFreqEnd: 1500, filterQ: 0.6, filterCurve: 's-curve' },
      tonal: { enabled: false, waveform: 'sine', gain: 0.04, pitchStart: 150, pitchEnd: 280, pitchCurve: 'linear', attack: 0.8, hold: 0.7, decay: 2.0, filterType: 'lowpass', filterFreq: 1200, filterQ: 0.3 },
      stereo: { width: 0.9, panStart: -0.15, panEnd: 0.15 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.6, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Turbo Spool',
    tags: ['riser', 'medium', 'punchy'],
    params: {
      duration: 1.0,
      seed: 11005,
      noise: { enabled: true, type: 'white', gain: 0.6, attack: 0.3, hold: 0.25, decay: 0.45, filterType: 'bandpass', filterFreqStart: 500, filterFreqEnd: 7000, filterQ: 2.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.25, pitchStart: 200, pitchEnd: 2500, pitchCurve: 'exponential', attack: 0.25, hold: 0.2, decay: 0.55, filterType: 'lowpass', filterFreq: 6000, filterQ: 1.5 },
      stereo: { width: 0.5, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Phantom Pass',
    tags: ['dark', 'flyby', 'medium'],
    params: {
      duration: 1.2,
      seed: 11006,
      noise: { enabled: true, type: 'pink', gain: 0.55, attack: 0.15, hold: 0.3, decay: 0.75, filterType: 'lowpass', filterFreqStart: 2500, filterFreqEnd: 400, filterQ: 1.2, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.2, pitchStart: 400, pitchEnd: 120, pitchCurve: 's-curve', attack: 0.1, hold: 0.25, decay: 0.85, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.8 },
      stereo: { width: 0.7, panStart: -0.8, panEnd: 0.8 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Comet Trail',
    tags: ['cinematic', 'long', 'bright'],
    params: {
      duration: 2.5,
      seed: 11007,
      noise: { enabled: true, type: 'white', gain: 0.5, attack: 0.6, hold: 0.5, decay: 1.4, filterType: 'bandpass', filterFreqStart: 600, filterFreqEnd: 8000, filterQ: 1.8, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'triangle', gain: 0.15, pitchStart: 300, pitchEnd: 2000, pitchCurve: 'exponential', attack: 0.5, hold: 0.4, decay: 1.6, filterType: 'lowpass', filterFreq: 7000, filterQ: 0.6 },
      stereo: { width: 0.75, panStart: -0.3, panEnd: 0.3 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Arrow Release',
    tags: ['short', 'punchy', 'natural'],
    params: {
      duration: 0.2,
      seed: 11008,
      noise: { enabled: true, type: 'white', gain: 0.8, attack: 0.005, hold: 0.02, decay: 0.175, filterType: 'bandpass', filterFreqStart: 2000, filterFreqEnd: 6000, filterQ: 3.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.1, pitchStart: 800, pitchEnd: 2000, pitchCurve: 'exponential', attack: 0.003, hold: 0.015, decay: 0.182, filterType: 'lowpass', filterFreq: 5000, filterQ: 0.7 },
      stereo: { width: 0.4, panStart: -0.3, panEnd: 0.6 },
      reverb: { enabled: false, type: 'room', mix: 0.1 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Warp Drive',
    tags: ['sci-fi', 'riser', 'heavy'],
    params: {
      duration: 2.0,
      seed: 11009,
      noise: { enabled: true, type: 'white', gain: 0.65, attack: 0.8, hold: 0.4, decay: 0.8, filterType: 'bandpass', filterFreqStart: 300, filterFreqEnd: 10000, filterQ: 2.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'square', gain: 0.2, pitchStart: 80, pitchEnd: 3000, pitchCurve: 'exponential', attack: 0.7, hold: 0.4, decay: 0.9, filterType: 'lowpass', filterFreq: 8000, filterQ: 2.5 },
      stereo: { width: 0.8, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Helicopter Chop',
    tags: ['flyby', 'heavy', 'medium'],
    params: {
      duration: 1.5,
      seed: 11010,
      noise: { enabled: true, type: 'white', gain: 0.7, attack: 0.2, hold: 0.35, decay: 0.95, filterType: 'bandpass', filterFreqStart: 400, filterFreqEnd: 3000, filterQ: 2.5, filterCurve: 's-curve' },
      tonal: { enabled: true, waveform: 'sawtooth', gain: 0.18, pitchStart: 250, pitchEnd: 100, pitchCurve: 's-curve', attack: 0.15, hold: 0.3, decay: 1.05, filterType: 'lowpass', filterFreq: 3000, filterQ: 1.0 },
      stereo: { width: 0.85, panStart: -1.0, panEnd: 1.0 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sparkle Dust',
    tags: ['bright', 'elegant', 'short'],
    params: {
      duration: 0.4,
      seed: 11011,
      noise: { enabled: true, type: 'white', gain: 0.45, attack: 0.02, hold: 0.08, decay: 0.3, filterType: 'highpass', filterFreqStart: 5000, filterFreqEnd: 10000, filterQ: 0.8, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.1, pitchStart: 2000, pitchEnd: 5000, pitchCurve: 'exponential', attack: 0.015, hold: 0.06, decay: 0.325, filterType: 'lowpass', filterFreq: 9000, filterQ: 0.5 },
      stereo: { width: 0.7, panStart: -0.4, panEnd: 0.4 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Gravity Well',
    tags: ['drop', 'heavy', 'cinematic'],
    params: {
      duration: 1.5,
      seed: 11012,
      noise: { enabled: true, type: 'pink', gain: 0.6, attack: 0.05, hold: 0.15, decay: 1.3, filterType: 'lowpass', filterFreqStart: 5000, filterFreqEnd: 100, filterQ: 1.5, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'sine', gain: 0.35, pitchStart: 600, pitchEnd: 25, pitchCurve: 'exponential', attack: 0.03, hold: 0.1, decay: 1.37, filterType: 'lowpass', filterFreq: 2000, filterQ: 1.0 },
      stereo: { width: 0.5, panStart: 0, panEnd: 0 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Laser Zap',
    tags: ['sci-fi', 'short', 'bright'],
    params: {
      duration: 0.15,
      seed: 11013,
      noise: { enabled: true, type: 'white', gain: 0.5, attack: 0.003, hold: 0.02, decay: 0.127, filterType: 'highpass', filterFreqStart: 4000, filterFreqEnd: 10000, filterQ: 5.0, filterCurve: 'exponential' },
      tonal: { enabled: true, waveform: 'square', gain: 0.3, pitchStart: 4000, pitchEnd: 800, pitchCurve: 'exponential', attack: 0.002, hold: 0.01, decay: 0.138, filterType: 'lowpass', filterFreq: 12000, filterQ: 3.0 },
      stereo: { width: 0.6, panStart: 0.4, panEnd: -0.4 },
      reverb: { enabled: true, type: 'plate', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
];

// ===================== IMPACT PRESETS =====================

const IMPACT_PRESETS = [
  {
    name: 'Mouse Click',
    tags: ['click', 'ui', 'light'],
    params: {
      duration: 0.03,
      seed: 40001,
      transient: { enabled: true, type: 'click', gain: 0.85, attack: 0.0005, decay: 0.008, filterFreq: 8000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.3, attack: 0.0005, decay: 0.012, filterType: 'highpass', filterFreq: 4000, filterQ: 1.0 },
      body: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 1200, pitchEnd: 800, attack: 0.001, decay: 0.015, filterFreq: 6000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 5000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.05 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'UI Tap',
    tags: ['tap', 'ui', 'light'],
    params: {
      duration: 0.06,
      seed: 40002,
      transient: { enabled: true, type: 'click', gain: 0.8, attack: 0.0005, decay: 0.012, filterFreq: 6000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.35, attack: 0.001, decay: 0.025, filterType: 'bandpass', filterFreq: 3000, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.2, pitch: 800, pitchEnd: 500, attack: 0.001, decay: 0.04, filterFreq: 3000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 8000, freqEnd: 3000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.08 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Soft Pop',
    tags: ['pop', 'ui', 'light'],
    params: {
      duration: 0.08,
      seed: 40003,
      transient: { enabled: true, type: 'tick', gain: 0.7, attack: 0.001, decay: 0.015, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.25, attack: 0.001, decay: 0.035, filterType: 'bandpass', filterFreq: 2500, filterQ: 2.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.35, pitch: 500, pitchEnd: 300, attack: 0.001, decay: 0.06, filterFreq: 2500 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 4000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 6000, freqEnd: 2000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.1 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Button Press',
    tags: ['click', 'ui', 'medium'],
    params: {
      duration: 0.1,
      seed: 40004,
      transient: { enabled: true, type: 'snap', gain: 0.75, attack: 0.001, decay: 0.018, filterFreq: 5500 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.3, attack: 0.001, decay: 0.04, filterType: 'bandpass', filterFreq: 2000, filterQ: 2.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.3, pitch: 400, pitchEnd: 200, attack: 0.001, decay: 0.07, filterFreq: 2000 },
      sub: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 60, pitchEnd: 40, attack: 0.005, decay: 0.08 },
      distortion: { enabled: false, amount: 0, tone: 4000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 6000, freqEnd: 2000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.1 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sharp Snap',
    tags: ['snap', 'medium', 'bright'],
    params: {
      duration: 0.08,
      seed: 40005,
      transient: { enabled: true, type: 'snap', gain: 0.95, attack: 0.0005, decay: 0.01, filterFreq: 7000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.45, attack: 0.0005, decay: 0.03, filterType: 'bandpass', filterFreq: 3500, filterQ: 3.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.2, pitch: 600, pitchEnd: 300, attack: 0.001, decay: 0.05, filterFreq: 3000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0.1, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 4000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.08 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Wood Knock',
    tags: ['knock', 'medium', 'natural'],
    params: {
      duration: 0.15,
      seed: 40006,
      transient: { enabled: true, type: 'click', gain: 0.8, attack: 0.001, decay: 0.02, filterFreq: 4000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.35, attack: 0.001, decay: 0.06, filterType: 'bandpass', filterFreq: 1500, filterQ: 2.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 300, pitchEnd: 150, attack: 0.001, decay: 0.12, filterFreq: 1800 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 80, pitchEnd: 50, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 3000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 4000, freqEnd: 1500, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.12 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Thump',
    tags: ['thump', 'heavy', 'low'],
    params: {
      duration: 0.25,
      seed: 40007,
      transient: { enabled: true, type: 'click', gain: 0.6, attack: 0.001, decay: 0.02, filterFreq: 3000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.3, attack: 0.001, decay: 0.08, filterType: 'lowpass', filterFreq: 1200, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 150, pitchEnd: 60, attack: 0.001, decay: 0.18, filterFreq: 1000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.45, pitch: 55, pitchEnd: 30, attack: 0.003, decay: 0.25 },
      distortion: { enabled: false, amount: 0, tone: 2000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 3000, freqEnd: 800, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Punch',
    tags: ['punch', 'heavy', 'medium'],
    params: {
      duration: 0.2,
      seed: 40008,
      transient: { enabled: true, type: 'snap', gain: 0.85, attack: 0.001, decay: 0.015, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.5, attack: 0.001, decay: 0.06, filterType: 'bandpass', filterFreq: 2000, filterQ: 2.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 200, pitchEnd: 80, attack: 0.001, decay: 0.15, filterFreq: 1500 },
      sub: { enabled: true, waveform: 'sine', gain: 0.35, pitch: 60, pitchEnd: 35, attack: 0.003, decay: 0.18 },
      distortion: { enabled: true, amount: 0.15, tone: 3000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 5000, freqEnd: 1500, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.12 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Door Slam',
    tags: ['slam', 'heavy', 'natural'],
    params: {
      duration: 0.35,
      seed: 40009,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.001, decay: 0.02, filterFreq: 4000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.55, attack: 0.001, decay: 0.1, filterType: 'bandpass', filterFreq: 1500, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.6, pitch: 180, pitchEnd: 60, attack: 0.001, decay: 0.25, filterFreq: 1200 },
      sub: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 50, pitchEnd: 25, attack: 0.003, decay: 0.3 },
      distortion: { enabled: false, amount: 0.1, tone: 2500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 5000, freqEnd: 1000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Metal Hit',
    tags: ['metal', 'heavy', 'bright'],
    params: {
      duration: 0.3,
      seed: 40010,
      transient: { enabled: true, type: 'tick', gain: 0.85, attack: 0.0005, decay: 0.01, filterFreq: 9000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.4, attack: 0.001, decay: 0.08, filterType: 'highpass', filterFreq: 3000, filterQ: 2.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.5, pitch: 500, pitchEnd: 250, attack: 0.001, decay: 0.2, filterFreq: 4000 },
      sub: { enabled: false, waveform: 'sine', gain: 0.2, pitch: 80, pitchEnd: 50, attack: 0.005, decay: 0.15 },
      distortion: { enabled: true, amount: 0.2, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 3000, Q: 1.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Deep Boom',
    tags: ['boom', 'cinematic', 'heavy'],
    params: {
      duration: 0.6,
      seed: 40011,
      transient: { enabled: true, type: 'click', gain: 0.7, attack: 0.001, decay: 0.025, filterFreq: 3000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.4, attack: 0.002, decay: 0.15, filterType: 'lowpass', filterFreq: 800, filterQ: 1.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 100, pitchEnd: 35, attack: 0.002, decay: 0.45, filterFreq: 600 },
      sub: { enabled: true, waveform: 'sine', gain: 0.6, pitch: 45, pitchEnd: 22, attack: 0.005, decay: 0.55 },
      distortion: { enabled: false, amount: 0.1, tone: 1500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 2000, freqEnd: 400, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cinematic Hit',
    tags: ['cinematic', 'heavy', 'epic'],
    params: {
      duration: 0.8,
      seed: 40012,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.001, decay: 0.02, filterFreq: 6000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.55, attack: 0.001, decay: 0.12, filterType: 'bandpass', filterFreq: 1800, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 150, pitchEnd: 40, attack: 0.001, decay: 0.5, filterFreq: 1200 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 50, pitchEnd: 22, attack: 0.005, decay: 0.7 },
      distortion: { enabled: true, amount: 0.25, tone: 2500 },
      filter: { enabled: true, type: 'lowpass', freqStart: 8000, freqEnd: 1500, Q: 0.8 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Trailer Impact',
    tags: ['cinematic', 'epic', 'heavy'],
    params: {
      duration: 1.2,
      seed: 40013,
      transient: { enabled: true, type: 'snap', gain: 0.95, attack: 0.0005, decay: 0.025, filterFreq: 7000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.6, attack: 0.001, decay: 0.2, filterType: 'bandpass', filterFreq: 1500, filterQ: 1.2 },
      body: { enabled: true, waveform: 'sine', gain: 0.8, pitch: 120, pitchEnd: 30, attack: 0.001, decay: 0.8, filterFreq: 1000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 40, pitchEnd: 20, attack: 0.005, decay: 1.0 },
      distortion: { enabled: true, amount: 0.35, tone: 2000 },
      filter: { enabled: true, type: 'lowpass', freqStart: 10000, freqEnd: 800, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.9, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Gunshot',
    tags: ['snap', 'heavy', 'bright'],
    params: {
      duration: 0.15,
      seed: 40014,
      transient: { enabled: true, type: 'snap', gain: 0.95, attack: 0.0005, decay: 0.008, filterFreq: 9000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.7, attack: 0.0005, decay: 0.05, filterType: 'highpass', filterFreq: 2000, filterQ: 1.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 250, pitchEnd: 80, attack: 0.001, decay: 0.1, filterFreq: 2000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.3, pitch: 60, pitchEnd: 30, attack: 0.002, decay: 0.12 },
      distortion: { enabled: true, amount: 0.4, tone: 4000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 8000, freqEnd: 2000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Subtle Tick',
    tags: ['tick', 'ui', 'light'],
    params: {
      duration: 0.02,
      seed: 40015,
      transient: { enabled: true, type: 'tick', gain: 0.7, attack: 0.0005, decay: 0.006, filterFreq: 10000 },
      noiseBurst: { enabled: false, type: 'white', gain: 0.15, attack: 0.0005, decay: 0.008, filterType: 'highpass', filterFreq: 5000, filterQ: 1.0 },
      body: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 1500, pitchEnd: 1000, attack: 0.001, decay: 0.01, filterFreq: 8000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 5000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.05 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Hammer Strike',
    tags: ['metal', 'heavy', 'medium'],
    params: {
      duration: 0.4,
      seed: 40016,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.001, decay: 0.015, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.45, attack: 0.001, decay: 0.08, filterType: 'bandpass', filterFreq: 2500, filterQ: 2.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.6, pitch: 350, pitchEnd: 120, attack: 0.001, decay: 0.3, filterFreq: 2500 },
      sub: { enabled: true, waveform: 'sine', gain: 0.35, pitch: 70, pitchEnd: 35, attack: 0.005, decay: 0.35 },
      distortion: { enabled: true, amount: 0.2, tone: 3500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 6000, freqEnd: 2000, Q: 1.0 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Explosion',
    tags: ['boom', 'cinematic', 'epic'],
    params: {
      duration: 1.5,
      seed: 40017,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.0005, decay: 0.03, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.7, attack: 0.001, decay: 0.3, filterType: 'bandpass', filterFreq: 1000, filterQ: 0.8 },
      body: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 80, pitchEnd: 25, attack: 0.002, decay: 1.0, filterFreq: 600 },
      sub: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 35, pitchEnd: 20, attack: 0.005, decay: 1.2 },
      distortion: { enabled: true, amount: 0.4, tone: 1500 },
      filter: { enabled: true, type: 'lowpass', freqStart: 6000, freqEnd: 400, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.9, limiterEnabled: true, ceiling: -1.0 },
    },
  },

  // ── Additional Impact Presets ──

  {
    name: 'Finger Tap',
    tags: ['tap', 'ui', 'light'],
    params: {
      duration: 0.04,
      seed: 41001,
      transient: { enabled: true, type: 'tick', gain: 0.75, attack: 0.0005, decay: 0.008, filterFreq: 7000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.2, attack: 0.0005, decay: 0.015, filterType: 'highpass', filterFreq: 4500, filterQ: 1.0 },
      body: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 1000, pitchEnd: 700, attack: 0.001, decay: 0.02, filterFreq: 5000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 5000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.05 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Bubble Pop',
    tags: ['pop', 'light', 'bright'],
    params: {
      duration: 0.06,
      seed: 41002,
      transient: { enabled: true, type: 'tick', gain: 0.65, attack: 0.001, decay: 0.01, filterFreq: 6000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.3, attack: 0.001, decay: 0.025, filterType: 'bandpass', filterFreq: 3500, filterQ: 3.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 600, pitchEnd: 350, attack: 0.001, decay: 0.04, filterFreq: 3000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 8000, freqEnd: 3000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.08 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Toggle Switch',
    tags: ['click', 'ui', 'light'],
    params: {
      duration: 0.025,
      seed: 41003,
      transient: { enabled: true, type: 'click', gain: 0.9, attack: 0.0005, decay: 0.006, filterFreq: 9000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.25, attack: 0.0005, decay: 0.01, filterType: 'highpass', filterFreq: 5000, filterQ: 0.7 },
      body: { enabled: false, waveform: 'sine', gain: 0.05, pitch: 1500, pitchEnd: 1000, attack: 0.001, decay: 0.01, filterFreq: 8000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 5000, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.03 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Typewriter Key',
    tags: ['click', 'medium', 'natural'],
    params: {
      duration: 0.07,
      seed: 41004,
      transient: { enabled: true, type: 'click', gain: 0.8, attack: 0.001, decay: 0.012, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.35, attack: 0.001, decay: 0.03, filterType: 'bandpass', filterFreq: 2500, filterQ: 2.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.25, pitch: 500, pitchEnd: 300, attack: 0.001, decay: 0.05, filterFreq: 2500 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 4000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 6000, freqEnd: 2000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.08 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cork Pop',
    tags: ['pop', 'medium', 'natural'],
    params: {
      duration: 0.1,
      seed: 41005,
      transient: { enabled: true, type: 'snap', gain: 0.8, attack: 0.001, decay: 0.015, filterFreq: 4500 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.4, attack: 0.001, decay: 0.04, filterType: 'bandpass', filterFreq: 2000, filterQ: 2.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.45, pitch: 350, pitchEnd: 180, attack: 0.001, decay: 0.07, filterFreq: 2000 },
      sub: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 80, pitchEnd: 50, attack: 0.005, decay: 0.08 },
      distortion: { enabled: false, amount: 0, tone: 3500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 5000, freqEnd: 1500, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.12 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Stapler Click',
    tags: ['click', 'medium', 'natural'],
    params: {
      duration: 0.08,
      seed: 41006,
      transient: { enabled: true, type: 'snap', gain: 0.85, attack: 0.0005, decay: 0.01, filterFreq: 6000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.4, attack: 0.001, decay: 0.03, filterType: 'bandpass', filterFreq: 3000, filterQ: 2.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.3, pitch: 450, pitchEnd: 200, attack: 0.001, decay: 0.06, filterFreq: 2800 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0.05, tone: 4000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 7000, freqEnd: 2000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.08 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Basketball Bounce',
    tags: ['thump', 'medium', 'natural'],
    params: {
      duration: 0.2,
      seed: 41007,
      transient: { enabled: true, type: 'click', gain: 0.75, attack: 0.001, decay: 0.02, filterFreq: 3500 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.3, attack: 0.001, decay: 0.06, filterType: 'bandpass', filterFreq: 1200, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.6, pitch: 180, pitchEnd: 90, attack: 0.001, decay: 0.15, filterFreq: 1200 },
      sub: { enabled: true, waveform: 'sine', gain: 0.3, pitch: 65, pitchEnd: 40, attack: 0.003, decay: 0.18 },
      distortion: { enabled: false, amount: 0, tone: 2500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 3000, freqEnd: 800, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.18 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cardboard Box',
    tags: ['thump', 'medium', 'natural'],
    params: {
      duration: 0.18,
      seed: 41008,
      transient: { enabled: true, type: 'click', gain: 0.7, attack: 0.001, decay: 0.018, filterFreq: 3000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.4, attack: 0.001, decay: 0.06, filterType: 'bandpass', filterFreq: 1000, filterQ: 1.8 },
      body: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 160, pitchEnd: 80, attack: 0.001, decay: 0.14, filterFreq: 1000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.2, pitch: 55, pitchEnd: 35, attack: 0.005, decay: 0.15 },
      distortion: { enabled: false, amount: 0, tone: 2000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 2500, freqEnd: 700, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.1 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Glass Clink',
    tags: ['metal', 'light', 'bright'],
    params: {
      duration: 0.15,
      seed: 41009,
      transient: { enabled: true, type: 'tick', gain: 0.7, attack: 0.0005, decay: 0.008, filterFreq: 10000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.2, attack: 0.001, decay: 0.03, filterType: 'highpass', filterFreq: 5000, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 800, pitchEnd: 600, attack: 0.001, decay: 0.12, filterFreq: 6000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 6000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 12000, freqEnd: 5000, Q: 0.7 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Anvil Strike',
    tags: ['metal', 'heavy', 'bright'],
    params: {
      duration: 0.5,
      seed: 41010,
      transient: { enabled: true, type: 'snap', gain: 0.95, attack: 0.0005, decay: 0.015, filterFreq: 8000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.5, attack: 0.001, decay: 0.1, filterType: 'highpass', filterFreq: 2500, filterQ: 2.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.6, pitch: 600, pitchEnd: 200, attack: 0.001, decay: 0.4, filterFreq: 4000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.25, pitch: 80, pitchEnd: 45, attack: 0.005, decay: 0.4 },
      distortion: { enabled: true, amount: 0.3, tone: 4000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 2000, Q: 1.0 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Body Punch',
    tags: ['punch', 'heavy', 'cinematic'],
    params: {
      duration: 0.25,
      seed: 41011,
      transient: { enabled: true, type: 'click', gain: 0.7, attack: 0.001, decay: 0.018, filterFreq: 3500 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.5, attack: 0.001, decay: 0.08, filterType: 'bandpass', filterFreq: 1500, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 180, pitchEnd: 60, attack: 0.001, decay: 0.2, filterFreq: 1200 },
      sub: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 55, pitchEnd: 28, attack: 0.003, decay: 0.22 },
      distortion: { enabled: true, amount: 0.15, tone: 2500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 4000, freqEnd: 1000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.1 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Stone Drop',
    tags: ['thump', 'heavy', 'natural'],
    params: {
      duration: 0.3,
      seed: 41012,
      transient: { enabled: true, type: 'click', gain: 0.75, attack: 0.001, decay: 0.02, filterFreq: 4000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.35, attack: 0.001, decay: 0.08, filterType: 'bandpass', filterFreq: 1200, filterQ: 1.8 },
      body: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 200, pitchEnd: 70, attack: 0.001, decay: 0.22, filterFreq: 1200 },
      sub: { enabled: true, waveform: 'sine', gain: 0.35, pitch: 60, pitchEnd: 30, attack: 0.003, decay: 0.28 },
      distortion: { enabled: false, amount: 0.05, tone: 2500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 4000, freqEnd: 800, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Car Door',
    tags: ['slam', 'heavy', 'natural'],
    params: {
      duration: 0.4,
      seed: 41013,
      transient: { enabled: true, type: 'snap', gain: 0.85, attack: 0.001, decay: 0.02, filterFreq: 4500 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.5, attack: 0.001, decay: 0.1, filterType: 'bandpass', filterFreq: 1500, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.6, pitch: 160, pitchEnd: 55, attack: 0.001, decay: 0.3, filterFreq: 1200 },
      sub: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 50, pitchEnd: 25, attack: 0.003, decay: 0.35 },
      distortion: { enabled: false, amount: 0.1, tone: 2500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 5000, freqEnd: 1000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Kick Drum',
    tags: ['thump', 'heavy', 'low'],
    params: {
      duration: 0.2,
      seed: 41014,
      transient: { enabled: true, type: 'click', gain: 0.85, attack: 0.0005, decay: 0.012, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.3, attack: 0.001, decay: 0.03, filterType: 'bandpass', filterFreq: 2000, filterQ: 2.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.8, pitch: 120, pitchEnd: 45, attack: 0.001, decay: 0.15, filterFreq: 800 },
      sub: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 55, pitchEnd: 30, attack: 0.002, decay: 0.18 },
      distortion: { enabled: false, amount: 0.05, tone: 3000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 4000, freqEnd: 600, Q: 0.7 },
      reverb: { enabled: false, type: 'room', mix: 0.08 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Snare Hit',
    tags: ['snap', 'medium', 'bright'],
    params: {
      duration: 0.15,
      seed: 41015,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.0005, decay: 0.01, filterFreq: 7000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.6, attack: 0.001, decay: 0.06, filterType: 'bandpass', filterFreq: 3000, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 250, pitchEnd: 150, attack: 0.001, decay: 0.1, filterFreq: 2500 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 70, pitchEnd: 40, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0.1, tone: 4000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 8000, freqEnd: 3000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.12 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Chest Thump',
    tags: ['thump', 'heavy', 'cinematic'],
    params: {
      duration: 0.35,
      seed: 41016,
      transient: { enabled: true, type: 'click', gain: 0.65, attack: 0.001, decay: 0.02, filterFreq: 3000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.35, attack: 0.002, decay: 0.1, filterType: 'lowpass', filterFreq: 1000, filterQ: 1.2 },
      body: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 130, pitchEnd: 45, attack: 0.001, decay: 0.28, filterFreq: 800 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 45, pitchEnd: 22, attack: 0.005, decay: 0.32 },
      distortion: { enabled: false, amount: 0.05, tone: 2000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 2500, freqEnd: 500, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cage Rattle',
    tags: ['metal', 'medium', 'bright'],
    params: {
      duration: 0.25,
      seed: 41017,
      transient: { enabled: true, type: 'tick', gain: 0.8, attack: 0.0005, decay: 0.01, filterFreq: 8000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.55, attack: 0.001, decay: 0.08, filterType: 'highpass', filterFreq: 3000, filterQ: 2.5 },
      body: { enabled: true, waveform: 'triangle', gain: 0.4, pitch: 450, pitchEnd: 200, attack: 0.001, decay: 0.18, filterFreq: 4000 },
      sub: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 70, pitchEnd: 40, attack: 0.005, decay: 0.15 },
      distortion: { enabled: true, amount: 0.15, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 3000, Q: 1.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Bowling Strike',
    tags: ['slam', 'heavy', 'natural'],
    params: {
      duration: 0.45,
      seed: 41018,
      transient: { enabled: true, type: 'snap', gain: 0.85, attack: 0.001, decay: 0.02, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.55, attack: 0.001, decay: 0.12, filterType: 'bandpass', filterFreq: 1800, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sine', gain: 0.6, pitch: 200, pitchEnd: 70, attack: 0.001, decay: 0.35, filterFreq: 1500 },
      sub: { enabled: true, waveform: 'sine', gain: 0.35, pitch: 55, pitchEnd: 28, attack: 0.005, decay: 0.4 },
      distortion: { enabled: false, amount: 0.1, tone: 3000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 5000, freqEnd: 1200, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Wrecking Ball',
    tags: ['boom', 'cinematic', 'epic'],
    params: {
      duration: 1.0,
      seed: 41019,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.001, decay: 0.025, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.6, attack: 0.001, decay: 0.2, filterType: 'bandpass', filterFreq: 1200, filterQ: 1.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.8, pitch: 100, pitchEnd: 30, attack: 0.001, decay: 0.7, filterFreq: 800 },
      sub: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 40, pitchEnd: 20, attack: 0.005, decay: 0.9 },
      distortion: { enabled: true, amount: 0.3, tone: 2000 },
      filter: { enabled: true, type: 'lowpass', freqStart: 6000, freqEnd: 500, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.88, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sub Drop',
    tags: ['boom', 'cinematic', 'low'],
    params: {
      duration: 1.5,
      seed: 41020,
      transient: { enabled: false, type: 'click', gain: 0.5, attack: 0.001, decay: 0.02, filterFreq: 3000 },
      noiseBurst: { enabled: false, type: 'white', gain: 0.2, attack: 0.002, decay: 0.1, filterType: 'lowpass', filterFreq: 600, filterQ: 0.7 },
      body: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 100, pitchEnd: 25, attack: 0.005, decay: 1.0, filterFreq: 400 },
      sub: { enabled: true, waveform: 'sine', gain: 0.8, pitch: 60, pitchEnd: 20, attack: 0.01, decay: 1.4 },
      distortion: { enabled: false, amount: 0.1, tone: 1000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 1000, freqEnd: 200, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.25 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Drum Fill Hit',
    tags: ['snap', 'medium', 'punchy'],
    params: {
      duration: 0.12,
      seed: 41021,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.0005, decay: 0.01, filterFreq: 6500 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.5, attack: 0.001, decay: 0.04, filterType: 'bandpass', filterFreq: 2500, filterQ: 2.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 200, pitchEnd: 100, attack: 0.001, decay: 0.08, filterFreq: 2000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.25, pitch: 60, pitchEnd: 35, attack: 0.003, decay: 0.1 },
      distortion: { enabled: false, amount: 0.1, tone: 3500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 7000, freqEnd: 2000, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.1 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cinematic Stomp',
    tags: ['cinematic', 'heavy', 'epic'],
    params: {
      duration: 0.5,
      seed: 41022,
      transient: { enabled: true, type: 'snap', gain: 0.85, attack: 0.001, decay: 0.02, filterFreq: 4000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.45, attack: 0.002, decay: 0.12, filterType: 'bandpass', filterFreq: 1200, filterQ: 1.2 },
      body: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 140, pitchEnd: 40, attack: 0.001, decay: 0.4, filterFreq: 1000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 48, pitchEnd: 22, attack: 0.005, decay: 0.45 },
      distortion: { enabled: true, amount: 0.15, tone: 2000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 4000, freqEnd: 600, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.25 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Shield Bash',
    tags: ['metal', 'cinematic', 'heavy'],
    params: {
      duration: 0.35,
      seed: 41023,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.001, decay: 0.015, filterFreq: 6000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.55, attack: 0.001, decay: 0.08, filterType: 'bandpass', filterFreq: 2500, filterQ: 2.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.55, pitch: 400, pitchEnd: 150, attack: 0.001, decay: 0.25, filterFreq: 3000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.35, pitch: 70, pitchEnd: 35, attack: 0.005, decay: 0.3 },
      distortion: { enabled: true, amount: 0.25, tone: 3500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 7000, freqEnd: 2000, Q: 1.0 },
      reverb: { enabled: true, type: 'plate', mix: 0.22 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Earthquake Rumble',
    tags: ['boom', 'cinematic', 'low'],
    params: {
      duration: 2.0,
      seed: 41024,
      transient: { enabled: true, type: 'click', gain: 0.6, attack: 0.002, decay: 0.03, filterFreq: 2500 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.5, attack: 0.005, decay: 0.4, filterType: 'lowpass', filterFreq: 600, filterQ: 0.8 },
      body: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 70, pitchEnd: 22, attack: 0.005, decay: 1.5, filterFreq: 400 },
      sub: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 30, pitchEnd: 20, attack: 0.01, decay: 1.8 },
      distortion: { enabled: true, amount: 0.2, tone: 1200 },
      filter: { enabled: false, type: 'lowpass', freqStart: 1500, freqEnd: 300, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Thunder Clap',
    tags: ['boom', 'cinematic', 'epic'],
    params: {
      duration: 0.8,
      seed: 41025,
      transient: { enabled: true, type: 'snap', gain: 0.95, attack: 0.0005, decay: 0.02, filterFreq: 6000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.65, attack: 0.001, decay: 0.15, filterType: 'bandpass', filterFreq: 1500, filterQ: 1.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 120, pitchEnd: 35, attack: 0.001, decay: 0.6, filterFreq: 1000 },
      sub: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 45, pitchEnd: 22, attack: 0.005, decay: 0.7 },
      distortion: { enabled: true, amount: 0.3, tone: 2000 },
      filter: { enabled: true, type: 'lowpass', freqStart: 8000, freqEnd: 1000, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.88, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Aggressive Distort',
    tags: ['cinematic', 'heavy', 'harsh'],
    params: {
      duration: 0.4,
      seed: 41026,
      transient: { enabled: true, type: 'snap', gain: 0.9, attack: 0.001, decay: 0.015, filterFreq: 5000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.55, attack: 0.001, decay: 0.08, filterType: 'bandpass', filterFreq: 2000, filterQ: 1.5 },
      body: { enabled: true, waveform: 'sawtooth', gain: 0.6, pitch: 180, pitchEnd: 60, attack: 0.001, decay: 0.3, filterFreq: 1500 },
      sub: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 55, pitchEnd: 25, attack: 0.003, decay: 0.35 },
      distortion: { enabled: true, amount: 0.6, tone: 2500 },
      filter: { enabled: true, type: 'lowpass', freqStart: 6000, freqEnd: 1200, Q: 1.0 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sword Clang',
    tags: ['metal', 'cinematic', 'bright'],
    params: {
      duration: 0.4,
      seed: 41027,
      transient: { enabled: true, type: 'tick', gain: 0.9, attack: 0.0005, decay: 0.008, filterFreq: 10000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.45, attack: 0.001, decay: 0.08, filterType: 'highpass', filterFreq: 4000, filterQ: 2.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.5, pitch: 700, pitchEnd: 350, attack: 0.001, decay: 0.3, filterFreq: 5000 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 80, pitchEnd: 50, attack: 0.005, decay: 0.2 },
      distortion: { enabled: true, amount: 0.2, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 12000, freqEnd: 3000, Q: 1.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.28 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Whomp Bass',
    tags: ['boom', 'heavy', 'low'],
    params: {
      duration: 0.6,
      seed: 41028,
      transient: { enabled: true, type: 'click', gain: 0.6, attack: 0.001, decay: 0.02, filterFreq: 3000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.3, attack: 0.002, decay: 0.1, filterType: 'lowpass', filterFreq: 800, filterQ: 1.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.8, pitch: 90, pitchEnd: 30, attack: 0.001, decay: 0.45, filterFreq: 500 },
      sub: { enabled: true, waveform: 'triangle', gain: 0.6, pitch: 40, pitchEnd: 20, attack: 0.005, decay: 0.55 },
      distortion: { enabled: true, amount: 0.15, tone: 1500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 2000, freqEnd: 400, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Muted Clap',
    tags: ['snap', 'medium', 'natural'],
    params: {
      duration: 0.1,
      seed: 41029,
      transient: { enabled: true, type: 'click', gain: 0.7, attack: 0.001, decay: 0.015, filterFreq: 4000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.55, attack: 0.001, decay: 0.04, filterType: 'bandpass', filterFreq: 2000, filterQ: 1.8 },
      body: { enabled: true, waveform: 'sine', gain: 0.2, pitch: 300, pitchEnd: 150, attack: 0.001, decay: 0.07, filterFreq: 1800 },
      sub: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 60, pitchEnd: 35, attack: 0.005, decay: 0.08 },
      distortion: { enabled: false, amount: 0.05, tone: 3000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 5000, freqEnd: 1500, Q: 0.7 },
      reverb: { enabled: true, type: 'room', mix: 0.1 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Notification Ping',
    tags: ['tap', 'ui', 'bright'],
    params: {
      duration: 0.08,
      seed: 41030,
      transient: { enabled: true, type: 'tick', gain: 0.65, attack: 0.0005, decay: 0.008, filterFreq: 8000 },
      noiseBurst: { enabled: false, type: 'white', gain: 0.15, attack: 0.001, decay: 0.02, filterType: 'highpass', filterFreq: 5000, filterQ: 1.0 },
      body: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 900, pitchEnd: 700, attack: 0.001, decay: 0.06, filterFreq: 5000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: false, amount: 0, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 5000, Q: 0.7 },
      reverb: { enabled: true, type: 'plate', mix: 0.15 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Trash Can Lid',
    tags: ['metal', 'heavy', 'natural'],
    params: {
      duration: 0.5,
      seed: 41031,
      transient: { enabled: true, type: 'snap', gain: 0.85, attack: 0.001, decay: 0.012, filterFreq: 7000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.5, attack: 0.001, decay: 0.1, filterType: 'highpass', filterFreq: 2500, filterQ: 2.0 },
      body: { enabled: true, waveform: 'triangle', gain: 0.55, pitch: 550, pitchEnd: 220, attack: 0.001, decay: 0.35, filterFreq: 4000 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 70, pitchEnd: 40, attack: 0.005, decay: 0.2 },
      distortion: { enabled: true, amount: 0.2, tone: 4500 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 3000, Q: 1.2 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'War Drum',
    tags: ['boom', 'cinematic', 'epic'],
    params: {
      duration: 0.7,
      seed: 41032,
      transient: { enabled: true, type: 'snap', gain: 0.85, attack: 0.001, decay: 0.025, filterFreq: 4000 },
      noiseBurst: { enabled: true, type: 'pink', gain: 0.4, attack: 0.002, decay: 0.12, filterType: 'bandpass', filterFreq: 1000, filterQ: 1.2 },
      body: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 110, pitchEnd: 40, attack: 0.001, decay: 0.55, filterFreq: 800 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 50, pitchEnd: 25, attack: 0.005, decay: 0.65 },
      distortion: { enabled: true, amount: 0.15, tone: 1800 },
      filter: { enabled: false, type: 'lowpass', freqStart: 3000, freqEnd: 600, Q: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sci-Fi Zap',
    tags: ['cinematic', 'bright', 'harsh'],
    params: {
      duration: 0.12,
      seed: 41033,
      transient: { enabled: true, type: 'tick', gain: 0.85, attack: 0.0005, decay: 0.008, filterFreq: 10000 },
      noiseBurst: { enabled: true, type: 'white', gain: 0.5, attack: 0.0005, decay: 0.04, filterType: 'bandpass', filterFreq: 4000, filterQ: 4.0 },
      body: { enabled: true, waveform: 'sawtooth', gain: 0.35, pitch: 3000, pitchEnd: 500, attack: 0.001, decay: 0.08, filterFreq: 6000 },
      sub: { enabled: false, waveform: 'sine', gain: 0, pitch: 50, pitchEnd: 30, attack: 0.005, decay: 0.1 },
      distortion: { enabled: true, amount: 0.35, tone: 5000 },
      filter: { enabled: false, type: 'lowpass', freqStart: 10000, freqEnd: 3000, Q: 1.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
];

// ===================== BRAAM DEFAULT PARAMS =====================

const BRAAM_DEFAULT_PARAMS = {
  duration: 2.0,
  seed: 60000,
  osc: {
    enabled: true,
    waveform: 'sawtooth',
    voices: 4,
    detune: 25,
    gain: 0.7,
    attack: 0.5,
    release: 1.5,
  },
  pitch: {
    enabled: true,
    start: 80,
    end: 200,
    curve: 'exponential',
  },
  noise: {
    enabled: true,
    type: 'pink',
    gain: 0.25,
    attack: 0.5,
    release: 1.0,
    filterType: 'lowpass',
    filterFreq: 800,
    filterQ: 1.0,
  },
  sub: {
    enabled: true,
    waveform: 'sine',
    gain: 0.5,
    pitch: 50,
    followPitch: false,
    attack: 0.3,
    release: 2.0,
  },
  filter: {
    enabled: true,
    type: 'lowpass',
    freqStart: 320,
    freqEnd: 3000,
    Q: 1.5,
    curve: 'exponential',
  },
  distortion: {
    enabled: false,
    amount: 0.2,
    tone: 1500,
  },
  stereo: {
    width: 0.6,
  },
  reverb: {
    enabled: true,
    type: 'hall',
    mix: 0.35,
  },
  master: {
    gain: 0.8,
    limiterEnabled: true,
    ceiling: -1.0,
  },
};

// ===================== BRAAM PRESETS =====================

const BRAAM_PRESETS = [
  {
    name: 'Classic Braam',
    tags: ['braam', 'cinematic', 'dark'],
    params: {
      duration: 3.0, seed: 60001,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 30, gain: 0.75, attack: 0.3, release: 2.5 },
      pitch: { enabled: true, start: 60, end: 60, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.3, release: 2.0, filterType: 'lowpass', filterFreq: 600, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 30, followPitch: true, attack: 0.2, release: 2.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 2500, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.15, tone: 1200 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Inception Horn',
    tags: ['braam', 'epic', 'heavy'],
    params: {
      duration: 4.0, seed: 60002,
      osc: { enabled: true, waveform: 'sawtooth', voices: 8, detune: 40, gain: 0.8, attack: 0.5, release: 3.0 },
      pitch: { enabled: true, start: 40, end: 45, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.5, release: 3.0, filterType: 'lowpass', filterFreq: 500, filterQ: 0.7 },
      sub: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 25, followPitch: true, attack: 0.3, release: 3.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 150, freqEnd: 2000, Q: 1.2, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.2, tone: 1000 },
      stereo: { width: 0.8 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Simple Riser',
    tags: ['riser', 'medium', 'bright'],
    params: {
      duration: 2.5, seed: 60003,
      osc: { enabled: true, waveform: 'sawtooth', voices: 4, detune: 20, gain: 0.65, attack: 0.8, release: 1.2 },
      pitch: { enabled: true, start: 100, end: 400, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.3, attack: 0.6, release: 1.5, filterType: 'bandpass', filterFreq: 2000, filterQ: 1.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.3, pitch: 50, followPitch: false, attack: 0.5, release: 1.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 400, freqEnd: 6000, Q: 2.0, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 2000 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Dark Fall',
    tags: ['fall', 'dark', 'cinematic'],
    params: {
      duration: 3.0, seed: 60004,
      osc: { enabled: true, waveform: 'sawtooth', voices: 5, detune: 35, gain: 0.7, attack: 0.05, release: 2.5 },
      pitch: { enabled: true, start: 300, end: 40, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.05, release: 2.5, filterType: 'lowpass', filterFreq: 1200, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 40, followPitch: false, attack: 0.1, release: 2.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 4000, freqEnd: 200, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.15, tone: 1500 },
      stereo: { width: 0.65 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Tension Riser',
    tags: ['riser', 'cinematic', 'long'],
    params: {
      duration: 6.0, seed: 60005,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 15, gain: 0.55, attack: 3.0, release: 2.5 },
      pitch: { enabled: true, start: 80, end: 600, curve: 's-curve' },
      noise: { enabled: true, type: 'white', gain: 0.35, attack: 2.5, release: 3.0, filterType: 'bandpass', filterFreq: 1500, filterQ: 2.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.3, pitch: 40, followPitch: false, attack: 2.0, release: 3.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 300, freqEnd: 8000, Q: 2.5, curve: 's-curve' },
      distortion: { enabled: false, amount: 0.1, tone: 2000 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sub Braam',
    tags: ['braam', 'heavy', 'low'],
    params: {
      duration: 2.5, seed: 60006,
      osc: { enabled: true, waveform: 'square', voices: 4, detune: 20, gain: 0.6, attack: 0.2, release: 2.0 },
      pitch: { enabled: true, start: 35, end: 35, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.1, attack: 0.2, release: 2.0, filterType: 'lowpass', filterFreq: 400, filterQ: 0.7 },
      sub: { enabled: true, waveform: 'sine', gain: 0.75, pitch: 25, followPitch: true, attack: 0.15, release: 2.3 },
      filter: { enabled: true, type: 'lowpass', freqStart: 150, freqEnd: 1200, Q: 1.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.25, tone: 800 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'White Noise Riser',
    tags: ['riser', 'bright', 'transition'],
    params: {
      duration: 3.0, seed: 60007,
      osc: { enabled: true, waveform: 'sawtooth', voices: 3, detune: 10, gain: 0.4, attack: 1.5, release: 1.0 },
      pitch: { enabled: true, start: 200, end: 1000, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.55, attack: 1.0, release: 1.5, filterType: 'highpass', filterFreq: 500, filterQ: 1.0 },
      sub: { enabled: false, waveform: 'sine', gain: 0.2, pitch: 50, followPitch: false, attack: 1.0, release: 1.5 },
      filter: { enabled: true, type: 'highpass', freqStart: 200, freqEnd: 4000, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 3000 },
      stereo: { width: 0.8 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Foghorn',
    tags: ['braam', 'heavy', 'dark'],
    params: {
      duration: 4.0, seed: 60008,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 45, gain: 0.7, attack: 0.8, release: 3.0 },
      pitch: { enabled: true, start: 50, end: 55, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.8, release: 2.5, filterType: 'lowpass', filterFreq: 500, filterQ: 0.6 },
      sub: { enabled: true, waveform: 'triangle', gain: 0.6, pitch: 28, followPitch: true, attack: 0.5, release: 3.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 180, freqEnd: 1800, Q: 1.0, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.2, tone: 1000 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'hall', mix: 0.5 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cinematic Drop',
    tags: ['fall', 'cinematic', 'heavy'],
    params: {
      duration: 2.0, seed: 60009,
      osc: { enabled: true, waveform: 'sawtooth', voices: 5, detune: 30, gain: 0.75, attack: 0.05, release: 1.8 },
      pitch: { enabled: true, start: 250, end: 30, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.25, attack: 0.03, release: 1.8, filterType: 'lowpass', filterFreq: 800, filterQ: 1.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.6, pitch: 30, followPitch: false, attack: 0.05, release: 1.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 5000, freqEnd: 150, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.2, tone: 1200 },
      stereo: { width: 0.65 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Siren Riser',
    tags: ['riser', 'bright', 'tonal'],
    params: {
      duration: 4.0, seed: 60010,
      osc: { enabled: true, waveform: 'square', voices: 3, detune: 8, gain: 0.5, attack: 2.0, release: 1.5 },
      pitch: { enabled: true, start: 150, end: 800, curve: 'linear' },
      noise: { enabled: true, type: 'white', gain: 0.2, attack: 1.5, release: 2.0, filterType: 'bandpass', filterFreq: 2500, filterQ: 2.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.2, pitch: 50, followPitch: false, attack: 1.0, release: 2.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 500, freqEnd: 5000, Q: 3.0, curve: 'linear' },
      distortion: { enabled: false, amount: 0.1, tone: 2500 },
      stereo: { width: 0.55 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Trailer Stinger',
    tags: ['braam', 'epic', 'short'],
    params: {
      duration: 1.5, seed: 60011,
      osc: { enabled: true, waveform: 'sawtooth', voices: 7, detune: 35, gain: 0.85, attack: 0.05, release: 1.3 },
      pitch: { enabled: true, start: 70, end: 65, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.05, release: 1.2, filterType: 'lowpass', filterFreq: 800, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 30, followPitch: true, attack: 0.03, release: 1.4 },
      filter: { enabled: true, type: 'lowpass', freqStart: 250, freqEnd: 3000, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.3, tone: 1200 },
      stereo: { width: 0.75 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.88, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Gentle Pad Rise',
    tags: ['riser', 'soft', 'ambient'],
    params: {
      duration: 5.0, seed: 60012,
      osc: { enabled: true, waveform: 'triangle', voices: 4, detune: 12, gain: 0.45, attack: 2.5, release: 2.0 },
      pitch: { enabled: true, start: 120, end: 300, curve: 's-curve' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 2.0, release: 2.5, filterType: 'lowpass', filterFreq: 1200, filterQ: 0.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.25, pitch: 60, followPitch: false, attack: 2.0, release: 2.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 500, freqEnd: 3000, Q: 0.8, curve: 's-curve' },
      distortion: { enabled: false, amount: 0.05, tone: 2000 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Distorted Braam',
    tags: ['braam', 'heavy', 'harsh'],
    params: {
      duration: 2.5, seed: 60013,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 40, gain: 0.75, attack: 0.2, release: 2.0 },
      pitch: { enabled: true, start: 55, end: 50, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.2, attack: 0.2, release: 2.0, filterType: 'bandpass', filterFreq: 1000, filterQ: 1.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 28, followPitch: true, attack: 0.15, release: 2.3 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 2500, Q: 2.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.5, tone: 1200 },
      stereo: { width: 0.65 },
      reverb: { enabled: true, type: 'hall', mix: 0.35 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Reverse Cymbal Rise',
    tags: ['riser', 'bright', 'transition'],
    params: {
      duration: 3.0, seed: 60014,
      osc: { enabled: false, waveform: 'sawtooth', voices: 2, detune: 5, gain: 0.2, attack: 1.5, release: 1.0 },
      pitch: { enabled: true, start: 300, end: 800, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.7, attack: 2.0, release: 0.8, filterType: 'highpass', filterFreq: 3000, filterQ: 0.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 50, followPitch: false, attack: 1.0, release: 1.0 },
      filter: { enabled: true, type: 'highpass', freqStart: 1000, freqEnd: 6000, Q: 1.0, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.05, tone: 5000 },
      stereo: { width: 0.85 },
      reverb: { enabled: true, type: 'plate', mix: 0.4 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Square Wave Braam',
    tags: ['braam', 'cinematic', 'tonal'],
    params: {
      duration: 2.5, seed: 60015,
      osc: { enabled: true, waveform: 'square', voices: 5, detune: 25, gain: 0.65, attack: 0.3, release: 2.0 },
      pitch: { enabled: true, start: 55, end: 55, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.3, release: 1.8, filterType: 'lowpass', filterFreq: 600, filterQ: 0.7 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 28, followPitch: true, attack: 0.2, release: 2.3 },
      filter: { enabled: true, type: 'lowpass', freqStart: 180, freqEnd: 2200, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.15, tone: 1200 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'hall', mix: 0.38 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Warped Fall',
    tags: ['fall', 'dark', 'heavy'],
    params: {
      duration: 3.5, seed: 60016,
      osc: { enabled: true, waveform: 'sawtooth', voices: 5, detune: 50, gain: 0.7, attack: 0.05, release: 3.0 },
      pitch: { enabled: true, start: 400, end: 25, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.05, release: 3.0, filterType: 'lowpass', filterFreq: 600, filterQ: 1.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 25, followPitch: false, attack: 0.1, release: 3.2 },
      filter: { enabled: true, type: 'lowpass', freqStart: 5000, freqEnd: 100, Q: 2.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.3, tone: 1000 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Massive Wall',
    tags: ['braam', 'epic', 'heavy'],
    params: {
      duration: 5.0, seed: 60017,
      osc: { enabled: true, waveform: 'sawtooth', voices: 8, detune: 50, gain: 0.8, attack: 1.0, release: 3.5 },
      pitch: { enabled: true, start: 45, end: 50, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 1.0, release: 3.0, filterType: 'lowpass', filterFreq: 600, filterQ: 0.7 },
      sub: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 25, followPitch: true, attack: 0.8, release: 4.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 3000, Q: 1.2, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.25, tone: 1000 },
      stereo: { width: 0.85 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Quick Transition Up',
    tags: ['riser', 'short', 'transition'],
    params: {
      duration: 1.0, seed: 60018,
      osc: { enabled: true, waveform: 'sawtooth', voices: 3, detune: 15, gain: 0.6, attack: 0.5, release: 0.4 },
      pitch: { enabled: true, start: 150, end: 600, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.4, attack: 0.4, release: 0.5, filterType: 'bandpass', filterFreq: 2000, filterQ: 2.0 },
      sub: { enabled: false, waveform: 'sine', gain: 0.2, pitch: 50, followPitch: false, attack: 0.3, release: 0.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 500, freqEnd: 8000, Q: 2.5, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 2500 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Quick Transition Down',
    tags: ['fall', 'short', 'transition'],
    params: {
      duration: 1.0, seed: 60019,
      osc: { enabled: true, waveform: 'sawtooth', voices: 3, detune: 15, gain: 0.6, attack: 0.05, release: 0.8 },
      pitch: { enabled: true, start: 500, end: 80, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.3, attack: 0.05, release: 0.8, filterType: 'lowpass', filterFreq: 1500, filterQ: 1.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.35, pitch: 40, followPitch: false, attack: 0.05, release: 0.9 },
      filter: { enabled: true, type: 'lowpass', freqStart: 6000, freqEnd: 200, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 1500 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Horror Drone',
    tags: ['braam', 'dark', 'long'],
    params: {
      duration: 8.0, seed: 60020,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 60, gain: 0.5, attack: 3.0, release: 4.5 },
      pitch: { enabled: true, start: 35, end: 40, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.25, attack: 2.0, release: 5.0, filterType: 'lowpass', filterFreq: 400, filterQ: 1.2 },
      sub: { enabled: true, waveform: 'sine', gain: 0.45, pitch: 22, followPitch: false, attack: 2.0, release: 5.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 150, freqEnd: 1200, Q: 2.0, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.2, tone: 800 },
      stereo: { width: 0.75 },
      reverb: { enabled: true, type: 'hall', mix: 0.5 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'EDM Build Riser',
    tags: ['riser', 'bright', 'long'],
    params: {
      duration: 8.0, seed: 60021,
      osc: { enabled: true, waveform: 'sawtooth', voices: 4, detune: 20, gain: 0.55, attack: 5.0, release: 2.5 },
      pitch: { enabled: true, start: 80, end: 1200, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.5, attack: 4.0, release: 3.0, filterType: 'highpass', filterFreq: 1000, filterQ: 1.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.2, pitch: 50, followPitch: false, attack: 3.0, release: 2.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 300, freqEnd: 12000, Q: 3.0, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 3000 },
      stereo: { width: 0.8 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Triangle Pad Braam',
    tags: ['braam', 'soft', 'tonal'],
    params: {
      duration: 3.0, seed: 60022,
      osc: { enabled: true, waveform: 'triangle', voices: 5, detune: 18, gain: 0.6, attack: 0.5, release: 2.3 },
      pitch: { enabled: true, start: 70, end: 70, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.1, attack: 0.5, release: 2.0, filterType: 'lowpass', filterFreq: 800, filterQ: 0.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.45, pitch: 35, followPitch: true, attack: 0.3, release: 2.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 300, freqEnd: 2000, Q: 1.0, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 1500 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Glitch Riser',
    tags: ['riser', 'harsh', 'short'],
    params: {
      duration: 1.5, seed: 60023,
      osc: { enabled: true, waveform: 'square', voices: 3, detune: 60, gain: 0.65, attack: 0.6, release: 0.7 },
      pitch: { enabled: true, start: 200, end: 1500, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.45, attack: 0.5, release: 0.8, filterType: 'bandpass', filterFreq: 3000, filterQ: 4.0 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 50, followPitch: false, attack: 0.3, release: 0.7 },
      filter: { enabled: true, type: 'bandpass', freqStart: 800, freqEnd: 6000, Q: 4.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.4, tone: 3000 },
      stereo: { width: 0.75 },
      reverb: { enabled: true, type: 'plate', mix: 0.15 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Earthquake Braam',
    tags: ['braam', 'epic', 'low'],
    params: {
      duration: 4.0, seed: 60024,
      osc: { enabled: true, waveform: 'sawtooth', voices: 7, detune: 45, gain: 0.75, attack: 0.3, release: 3.5 },
      pitch: { enabled: true, start: 30, end: 35, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.25, attack: 0.3, release: 3.0, filterType: 'lowpass', filterFreq: 400, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.8, pitch: 20, followPitch: true, attack: 0.2, release: 3.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 120, freqEnd: 1500, Q: 1.2, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.35, tone: 800 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Soft Fall',
    tags: ['fall', 'soft', 'ambient'],
    params: {
      duration: 3.0, seed: 60025,
      osc: { enabled: true, waveform: 'triangle', voices: 4, detune: 15, gain: 0.45, attack: 0.05, release: 2.5 },
      pitch: { enabled: true, start: 250, end: 60, curve: 's-curve' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.05, release: 2.5, filterType: 'lowpass', filterFreq: 1000, filterQ: 0.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.3, pitch: 40, followPitch: false, attack: 0.1, release: 2.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 3000, freqEnd: 300, Q: 0.8, curve: 's-curve' },
      distortion: { enabled: false, amount: 0.05, tone: 1500 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Metal Braam',
    tags: ['braam', 'harsh', 'bright'],
    params: {
      duration: 2.5, seed: 60026,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 35, gain: 0.7, attack: 0.15, release: 2.0 },
      pitch: { enabled: true, start: 80, end: 75, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.3, attack: 0.15, release: 1.8, filterType: 'highpass', filterFreq: 2000, filterQ: 2.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.45, pitch: 35, followPitch: true, attack: 0.1, release: 2.3 },
      filter: { enabled: true, type: 'lowpass', freqStart: 300, freqEnd: 5000, Q: 2.5, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.35, tone: 2000 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Slow Bloom Riser',
    tags: ['riser', 'ambient', 'long'],
    params: {
      duration: 10.0, seed: 60027,
      osc: { enabled: true, waveform: 'triangle', voices: 5, detune: 10, gain: 0.4, attack: 6.0, release: 3.5 },
      pitch: { enabled: true, start: 60, end: 250, curve: 's-curve' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 4.0, release: 5.0, filterType: 'lowpass', filterFreq: 1500, filterQ: 0.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.25, pitch: 35, followPitch: false, attack: 3.0, release: 5.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 400, freqEnd: 4000, Q: 1.0, curve: 's-curve' },
      distortion: { enabled: false, amount: 0.05, tone: 2000 },
      stereo: { width: 0.8 },
      reverb: { enabled: true, type: 'hall', mix: 0.5 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Power Down',
    tags: ['fall', 'cinematic', 'tonal'],
    params: {
      duration: 2.0, seed: 60028,
      osc: { enabled: true, waveform: 'square', voices: 4, detune: 20, gain: 0.6, attack: 0.05, release: 1.8 },
      pitch: { enabled: true, start: 600, end: 30, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.2, attack: 0.05, release: 1.5, filterType: 'lowpass', filterFreq: 2000, filterQ: 1.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 30, followPitch: false, attack: 0.05, release: 1.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 8000, freqEnd: 100, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.15, tone: 1500 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'room', mix: 0.25 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Dubstep Growl',
    tags: ['braam', 'heavy', 'harsh'],
    params: {
      duration: 2.0, seed: 60029,
      osc: { enabled: true, waveform: 'sawtooth', voices: 4, detune: 30, gain: 0.75, attack: 0.1, release: 1.7 },
      pitch: { enabled: true, start: 60, end: 55, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.2, attack: 0.1, release: 1.5, filterType: 'bandpass', filterFreq: 1200, filterQ: 3.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.6, pitch: 30, followPitch: true, attack: 0.08, release: 1.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 3000, Q: 5.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.55, tone: 1500 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Ethereal Rise',
    tags: ['riser', 'ambient', 'soft'],
    params: {
      duration: 5.0, seed: 60030,
      osc: { enabled: true, waveform: 'sine', voices: 6, detune: 8, gain: 0.35, attack: 3.0, release: 1.8 },
      pitch: { enabled: true, start: 200, end: 500, curve: 's-curve' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 2.0, release: 2.5, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 50, followPitch: false, attack: 2.0, release: 2.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 600, freqEnd: 4000, Q: 0.7, curve: 's-curve' },
      distortion: { enabled: false, amount: 0.05, tone: 2500 },
      stereo: { width: 0.8 },
      reverb: { enabled: true, type: 'hall', mix: 0.55 },
      master: { gain: 0.7, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'War Horn',
    tags: ['braam', 'epic', 'cinematic'],
    params: {
      duration: 3.5, seed: 60031,
      osc: { enabled: true, waveform: 'sawtooth', voices: 7, detune: 35, gain: 0.8, attack: 0.4, release: 2.8 },
      pitch: { enabled: true, start: 55, end: 60, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.18, attack: 0.4, release: 2.5, filterType: 'lowpass', filterFreq: 600, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 28, followPitch: true, attack: 0.3, release: 3.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 2800, Q: 1.5, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.2, tone: 1200 },
      stereo: { width: 0.75 },
      reverb: { enabled: true, type: 'hall', mix: 0.42 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Tape Stop',
    tags: ['fall', 'short', 'tonal'],
    params: {
      duration: 0.8, seed: 60032,
      osc: { enabled: true, waveform: 'sawtooth', voices: 3, detune: 15, gain: 0.65, attack: 0.02, release: 0.7 },
      pitch: { enabled: true, start: 400, end: 20, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.02, release: 0.7, filterType: 'lowpass', filterFreq: 1500, filterQ: 0.8 },
      sub: { enabled: false, waveform: 'sine', gain: 0.2, pitch: 30, followPitch: false, attack: 0.02, release: 0.7 },
      filter: { enabled: true, type: 'lowpass', freqStart: 6000, freqEnd: 100, Q: 1.0, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 1500 },
      stereo: { width: 0.4 },
      reverb: { enabled: true, type: 'room', mix: 0.15 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cathedral Braam',
    tags: ['braam', 'cinematic', 'long'],
    params: {
      duration: 6.0, seed: 60033,
      osc: { enabled: true, waveform: 'sawtooth', voices: 8, detune: 30, gain: 0.65, attack: 1.0, release: 4.5 },
      pitch: { enabled: true, start: 50, end: 55, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.12, attack: 1.0, release: 4.0, filterType: 'lowpass', filterFreq: 500, filterQ: 0.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 25, followPitch: true, attack: 0.8, release: 5.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 2200, Q: 1.0, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.12, tone: 1000 },
      stereo: { width: 0.8 },
      reverb: { enabled: true, type: 'hall', mix: 0.55 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Aggressive Riser',
    tags: ['riser', 'heavy', 'harsh'],
    params: {
      duration: 2.0, seed: 60034,
      osc: { enabled: true, waveform: 'sawtooth', voices: 5, detune: 40, gain: 0.75, attack: 1.0, release: 0.8 },
      pitch: { enabled: true, start: 80, end: 800, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.4, attack: 0.8, release: 1.0, filterType: 'bandpass', filterFreq: 2500, filterQ: 3.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.3, pitch: 40, followPitch: false, attack: 0.5, release: 1.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 400, freqEnd: 10000, Q: 3.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.3, tone: 2500 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Low Rumble Braam',
    tags: ['braam', 'dark', 'low'],
    params: {
      duration: 3.5, seed: 60035,
      osc: { enabled: true, waveform: 'sawtooth', voices: 5, detune: 25, gain: 0.6, attack: 0.5, release: 2.8 },
      pitch: { enabled: true, start: 40, end: 42, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.5, release: 2.5, filterType: 'lowpass', filterFreq: 350, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.7, pitch: 22, followPitch: true, attack: 0.3, release: 3.0 },
      filter: { enabled: true, type: 'lowpass', freqStart: 130, freqEnd: 1000, Q: 1.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.2, tone: 800 },
      stereo: { width: 0.55 },
      reverb: { enabled: true, type: 'hall', mix: 0.42 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Filtered Sweep Rise',
    tags: ['riser', 'tonal', 'medium'],
    params: {
      duration: 3.0, seed: 60036,
      osc: { enabled: true, waveform: 'sawtooth', voices: 4, detune: 18, gain: 0.6, attack: 1.5, release: 1.2 },
      pitch: { enabled: true, start: 100, end: 100, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.25, attack: 1.0, release: 1.5, filterType: 'bandpass', filterFreq: 1500, filterQ: 2.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.3, pitch: 50, followPitch: true, attack: 0.8, release: 1.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 100, freqEnd: 8000, Q: 3.0, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 2000 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Synth Brass Stab',
    tags: ['braam', 'short', 'bright'],
    params: {
      duration: 1.0, seed: 60037,
      osc: { enabled: true, waveform: 'sawtooth', voices: 5, detune: 22, gain: 0.8, attack: 0.03, release: 0.9 },
      pitch: { enabled: true, start: 120, end: 110, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.03, release: 0.8, filterType: 'lowpass', filterFreq: 1200, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 55, followPitch: true, attack: 0.02, release: 0.9 },
      filter: { enabled: true, type: 'lowpass', freqStart: 400, freqEnd: 4000, Q: 1.8, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.15, tone: 2000 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Deep Space Fall',
    tags: ['fall', 'dark', 'long'],
    params: {
      duration: 6.0, seed: 60038,
      osc: { enabled: true, waveform: 'sawtooth', voices: 5, detune: 35, gain: 0.55, attack: 0.05, release: 5.5 },
      pitch: { enabled: true, start: 200, end: 20, curve: 's-curve' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.05, release: 5.0, filterType: 'lowpass', filterFreq: 600, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.45, pitch: 22, followPitch: false, attack: 0.1, release: 5.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 3000, freqEnd: 80, Q: 1.5, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.15, tone: 800 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.5 },
      master: { gain: 0.75, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Pulsing Braam',
    tags: ['braam', 'cinematic', 'tonal'],
    params: {
      duration: 3.0, seed: 60039,
      osc: { enabled: true, waveform: 'square', voices: 4, detune: 30, gain: 0.65, attack: 0.2, release: 2.5 },
      pitch: { enabled: true, start: 65, end: 60, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.2, release: 2.2, filterType: 'lowpass', filterFreq: 500, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 32, followPitch: true, attack: 0.15, release: 2.7 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 2500, Q: 2.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.18, tone: 1200 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'hall', mix: 0.38 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Sci-Fi Alarm Rise',
    tags: ['riser', 'bright', 'tonal'],
    params: {
      duration: 2.0, seed: 60040,
      osc: { enabled: true, waveform: 'sawtooth', voices: 3, detune: 8, gain: 0.55, attack: 1.0, release: 0.8 },
      pitch: { enabled: true, start: 300, end: 2000, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.2, attack: 0.8, release: 1.0, filterType: 'highpass', filterFreq: 2000, filterQ: 1.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 50, followPitch: false, attack: 0.5, release: 0.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 1000, freqEnd: 10000, Q: 2.5, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 3000 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.2 },
      master: { gain: 0.78, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Thunder Braam',
    tags: ['braam', 'epic', 'dark'],
    params: {
      duration: 3.5, seed: 60041,
      osc: { enabled: true, waveform: 'sawtooth', voices: 7, detune: 50, gain: 0.75, attack: 0.15, release: 3.0 },
      pitch: { enabled: true, start: 50, end: 45, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.3, attack: 0.1, release: 3.0, filterType: 'bandpass', filterFreq: 800, filterQ: 1.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 25, followPitch: true, attack: 0.1, release: 3.3 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 3500, Q: 1.8, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.35, tone: 1200 },
      stereo: { width: 0.8 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.85, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Subtle Rise',
    tags: ['riser', 'soft', 'short'],
    params: {
      duration: 1.5, seed: 60042,
      osc: { enabled: true, waveform: 'triangle', voices: 3, detune: 8, gain: 0.35, attack: 0.8, release: 0.5 },
      pitch: { enabled: true, start: 120, end: 250, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.6, release: 0.7, filterType: 'lowpass', filterFreq: 1500, filterQ: 0.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.15, pitch: 50, followPitch: false, attack: 0.5, release: 0.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 500, freqEnd: 3000, Q: 0.8, curve: 'linear' },
      distortion: { enabled: false, amount: 0.05, tone: 2000 },
      stereo: { width: 0.5 },
      reverb: { enabled: true, type: 'plate', mix: 0.3 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Stacked Fifths',
    tags: ['braam', 'tonal', 'cinematic'],
    params: {
      duration: 3.0, seed: 60043,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 5, gain: 0.7, attack: 0.3, release: 2.5 },
      pitch: { enabled: true, start: 55, end: 55, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.1, attack: 0.3, release: 2.0, filterType: 'lowpass', filterFreq: 600, filterQ: 0.5 },
      sub: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 28, followPitch: true, attack: 0.2, release: 2.7 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 2500, Q: 1.2, curve: 'exponential' },
      distortion: { enabled: false, amount: 0.1, tone: 1500 },
      stereo: { width: 0.65 },
      reverb: { enabled: true, type: 'hall', mix: 0.4 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Creepy Fall',
    tags: ['fall', 'dark', 'ambient'],
    params: {
      duration: 5.0, seed: 60044,
      osc: { enabled: true, waveform: 'sawtooth', voices: 4, detune: 50, gain: 0.5, attack: 0.05, release: 4.5 },
      pitch: { enabled: true, start: 300, end: 25, curve: 's-curve' },
      noise: { enabled: true, type: 'pink', gain: 0.25, attack: 0.05, release: 4.5, filterType: 'lowpass', filterFreq: 600, filterQ: 1.2 },
      sub: { enabled: true, waveform: 'sine', gain: 0.4, pitch: 22, followPitch: false, attack: 0.1, release: 4.8 },
      filter: { enabled: true, type: 'lowpass', freqStart: 3000, freqEnd: 100, Q: 2.5, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.2, tone: 800 },
      stereo: { width: 0.75 },
      reverb: { enabled: true, type: 'hall', mix: 0.5 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Punchy Braam',
    tags: ['braam', 'short', 'heavy'],
    params: {
      duration: 1.2, seed: 60045,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 28, gain: 0.85, attack: 0.03, release: 1.0 },
      pitch: { enabled: true, start: 70, end: 65, curve: 'exponential' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.03, release: 0.9, filterType: 'lowpass', filterFreq: 800, filterQ: 1.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.65, pitch: 30, followPitch: true, attack: 0.02, release: 1.1 },
      filter: { enabled: true, type: 'lowpass', freqStart: 300, freqEnd: 3500, Q: 1.8, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.25, tone: 1200 },
      stereo: { width: 0.6 },
      reverb: { enabled: true, type: 'hall', mix: 0.3 },
      master: { gain: 0.88, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Detuned Wash Rise',
    tags: ['riser', 'ambient', 'medium'],
    params: {
      duration: 4.0, seed: 60046,
      osc: { enabled: true, waveform: 'sawtooth', voices: 8, detune: 80, gain: 0.45, attack: 2.5, release: 1.2 },
      pitch: { enabled: true, start: 80, end: 300, curve: 's-curve' },
      noise: { enabled: true, type: 'pink', gain: 0.3, attack: 2.0, release: 1.5, filterType: 'lowpass', filterFreq: 1500, filterQ: 0.6 },
      sub: { enabled: false, waveform: 'sine', gain: 0.2, pitch: 40, followPitch: false, attack: 1.5, release: 1.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 300, freqEnd: 5000, Q: 1.0, curve: 's-curve' },
      distortion: { enabled: false, amount: 0.1, tone: 2000 },
      stereo: { width: 0.9 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Cinematic Sustain',
    tags: ['braam', 'cinematic', 'long'],
    params: {
      duration: 6.0, seed: 60047,
      osc: { enabled: true, waveform: 'sawtooth', voices: 6, detune: 25, gain: 0.65, attack: 0.5, release: 5.0 },
      pitch: { enabled: true, start: 55, end: 58, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.15, attack: 0.5, release: 4.5, filterType: 'lowpass', filterFreq: 500, filterQ: 0.7 },
      sub: { enabled: true, waveform: 'sine', gain: 0.55, pitch: 28, followPitch: true, attack: 0.3, release: 5.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 200, freqEnd: 2000, Q: 1.0, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.12, tone: 1000 },
      stereo: { width: 0.7 },
      reverb: { enabled: true, type: 'hall', mix: 0.45 },
      master: { gain: 0.8, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Wobble Fall',
    tags: ['fall', 'heavy', 'harsh'],
    params: {
      duration: 2.5, seed: 60048,
      osc: { enabled: true, waveform: 'sawtooth', voices: 4, detune: 40, gain: 0.7, attack: 0.05, release: 2.2 },
      pitch: { enabled: true, start: 350, end: 35, curve: 'exponential' },
      noise: { enabled: true, type: 'white', gain: 0.25, attack: 0.05, release: 2.0, filterType: 'bandpass', filterFreq: 1000, filterQ: 2.0 },
      sub: { enabled: true, waveform: 'sine', gain: 0.5, pitch: 30, followPitch: false, attack: 0.05, release: 2.3 },
      filter: { enabled: true, type: 'lowpass', freqStart: 5000, freqEnd: 150, Q: 4.0, curve: 'exponential' },
      distortion: { enabled: true, amount: 0.4, tone: 1500 },
      stereo: { width: 0.65 },
      reverb: { enabled: true, type: 'room', mix: 0.2 },
      master: { gain: 0.82, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Minimal Notification Rise',
    tags: ['riser', 'soft', 'short'],
    params: {
      duration: 1.0, seed: 60049,
      osc: { enabled: true, waveform: 'sine', voices: 2, detune: 5, gain: 0.4, attack: 0.6, release: 0.3 },
      pitch: { enabled: true, start: 200, end: 400, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.1, attack: 0.4, release: 0.4, filterType: 'lowpass', filterFreq: 2000, filterQ: 0.5 },
      sub: { enabled: false, waveform: 'sine', gain: 0.1, pitch: 50, followPitch: false, attack: 0.3, release: 0.3 },
      filter: { enabled: true, type: 'lowpass', freqStart: 600, freqEnd: 3000, Q: 0.7, curve: 'linear' },
      distortion: { enabled: false, amount: 0.05, tone: 2000 },
      stereo: { width: 0.4 },
      reverb: { enabled: true, type: 'plate', mix: 0.25 },
      master: { gain: 0.72, limiterEnabled: true, ceiling: -1.0 },
    },
  },
  {
    name: 'Apocalypse Horn',
    tags: ['braam', 'epic', 'heavy'],
    params: {
      duration: 5.0, seed: 60050,
      osc: { enabled: true, waveform: 'sawtooth', voices: 8, detune: 55, gain: 0.85, attack: 0.5, release: 4.0 },
      pitch: { enabled: true, start: 35, end: 40, curve: 'linear' },
      noise: { enabled: true, type: 'pink', gain: 0.2, attack: 0.5, release: 4.0, filterType: 'lowpass', filterFreq: 400, filterQ: 0.8 },
      sub: { enabled: true, waveform: 'sine', gain: 0.8, pitch: 20, followPitch: true, attack: 0.3, release: 4.5 },
      filter: { enabled: true, type: 'lowpass', freqStart: 150, freqEnd: 2500, Q: 1.5, curve: 's-curve' },
      distortion: { enabled: true, amount: 0.35, tone: 1000 },
      stereo: { width: 0.85 },
      reverb: { enabled: true, type: 'hall', mix: 0.5 },
      master: { gain: 0.88, limiterEnabled: true, ceiling: -1.0 },
    },
  },
];

// ===================== AUDIO ENGINE =====================

let audioCtx = null;
let currentNodes = [];
let currentSources = [];
let isPlaying = false;
let autoStopTimer = null;
let analyserNode = null;
let animFrameId = null;
let lastRenderedBuffer = null;

function getAudioContext() {
  if (!audioCtx || audioCtx.state === 'closed') {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  return audioCtx;
}

function buildGraph(ctx, params, startTime) {
  const nodes = [];
  const sources = [];
  const duration = params.duration;
  const reverbTail = params.reverb.enabled ? getReverbTailDuration(params.reverb.type) : 0;
  const totalDuration = duration + reverbTail + 0.15;

  // Mixer
  const mixer = ctx.createGain();
  mixer.gain.value = 1.0;
  nodes.push(mixer);

  // === NOISE LAYER ===
  if (params.noise.enabled) {
    const noiseBuf = createNoiseBuffer(ctx, params.noise.type, totalDuration, params.seed, params.stereo.width);
    const noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = noiseBuf;
    nodes.push(noiseSrc);
    sources.push(noiseSrc);

    const nFilter = ctx.createBiquadFilter();
    nFilter.type = params.noise.filterType;
    nFilter.Q.value = params.noise.filterQ;
    scheduleCurve(nFilter.frequency, params.noise.filterFreqStart, params.noise.filterFreqEnd, startTime, duration, params.noise.filterCurve);
    nodes.push(nFilter);

    const nEnv = ctx.createGain();
    const nDec = Math.max(0.01, duration - params.noise.attack - params.noise.hold);
    scheduleEnvelope(nEnv.gain, params.noise.gain, params.noise.attack,
      Math.min(params.noise.hold, duration - params.noise.attack),
      params.noise.decay > 0 ? params.noise.decay : nDec,
      startTime);
    nodes.push(nEnv);

    noiseSrc.connect(nFilter);
    nFilter.connect(nEnv);
    nEnv.connect(mixer);
    noiseSrc.start(startTime);
    noiseSrc.stop(startTime + totalDuration);
  }

  // === TONAL LAYER ===
  if (params.tonal.enabled) {
    const osc = ctx.createOscillator();
    osc.type = params.tonal.waveform;
    scheduleCurve(osc.frequency, params.tonal.pitchStart, params.tonal.pitchEnd, startTime, duration, params.tonal.pitchCurve);
    nodes.push(osc);
    sources.push(osc);

    const tFilter = ctx.createBiquadFilter();
    tFilter.type = params.tonal.filterType;
    tFilter.frequency.value = params.tonal.filterFreq;
    tFilter.Q.value = params.tonal.filterQ;
    nodes.push(tFilter);

    const tEnv = ctx.createGain();
    const tDec = Math.max(0.01, duration - params.tonal.attack - params.tonal.hold);
    scheduleEnvelope(tEnv.gain, params.tonal.gain, params.tonal.attack,
      Math.min(params.tonal.hold, duration - params.tonal.attack),
      params.tonal.decay > 0 ? params.tonal.decay : tDec,
      startTime);
    nodes.push(tEnv);

    osc.connect(tFilter);
    tFilter.connect(tEnv);
    tEnv.connect(mixer);
    osc.start(startTime);
    osc.stop(startTime + totalDuration);
  }

  // === PANNER ===
  const panner = ctx.createStereoPanner();
  if (params.stereo.panStart !== params.stereo.panEnd) {
    scheduleCurve(panner.pan, params.stereo.panStart, params.stereo.panEnd, startTime, duration, 'linear');
  } else {
    panner.pan.setValueAtTime(params.stereo.panStart, startTime);
  }
  nodes.push(panner);
  mixer.connect(panner);

  // === REVERB ===
  let preOut;
  if (params.reverb.enabled) {
    const irBuf = generateIRBuffer(ctx, params.reverb.type);
    const conv = ctx.createConvolver();
    conv.buffer = irBuf;
    nodes.push(conv);

    const dryG = ctx.createGain();
    dryG.gain.value = 1 - params.reverb.mix;
    const wetG = ctx.createGain();
    wetG.gain.value = params.reverb.mix;
    const postMix = ctx.createGain();
    postMix.gain.value = 1.0;
    nodes.push(dryG, wetG, postMix);

    panner.connect(dryG);
    panner.connect(conv);
    conv.connect(wetG);
    dryG.connect(postMix);
    wetG.connect(postMix);
    preOut = postMix;
  } else {
    preOut = panner;
  }

  // === LIMITER ===
  if (params.master.limiterEnabled) {
    const lim = ctx.createDynamicsCompressor();
    lim.threshold.value = params.master.ceiling;
    lim.knee.value = 0;
    lim.ratio.value = 20;
    lim.attack.value = 0.001;
    lim.release.value = 0.01;
    nodes.push(lim);
    preOut.connect(lim);
    preOut = lim;
  }

  // === MASTER ===
  const masterG = ctx.createGain();
  masterG.gain.value = params.master.gain;
  nodes.push(masterG);
  preOut.connect(masterG);

  return { nodes, sources, masterG, totalDuration };
}

// ===================== IMPACT AUDIO ENGINE =====================

function buildImpactGraph(ctx, params, startTime) {
  const nodes = [];
  const sources = [];
  const duration = params.duration;
  const reverbTail = params.reverb.enabled ? getReverbTailDuration(params.reverb.type) : 0;
  const totalDuration = duration + reverbTail + 0.15;

  const mixer = ctx.createGain();
  mixer.gain.value = 1.0;
  nodes.push(mixer);

  // === TRANSIENT LAYER ===
  if (params.transient.enabled) {
    const tLen = Math.ceil(0.2 * ctx.sampleRate);
    const tBuf = ctx.createBuffer(1, tLen, ctx.sampleRate);
    const tData = tBuf.getChannelData(0);
    const rng = new SeededRandom(params.seed);

    if (params.transient.type === 'tick') {
      // Impulse-like click
      tData[0] = 1; tData[1] = -0.8; tData[2] = 0.5; tData[3] = -0.3;
      for (let i = 4; i < tLen; i++) tData[i] = (rng.next() * 2 - 1) * 0.05;
    } else {
      for (let i = 0; i < tLen; i++) tData[i] = rng.next() * 2 - 1;
    }

    const tSrc = ctx.createBufferSource();
    tSrc.buffer = tBuf;
    nodes.push(tSrc); sources.push(tSrc);

    const tFilter = ctx.createBiquadFilter();
    tFilter.frequency.value = params.transient.filterFreq;
    if (params.transient.type === 'snap') {
      tFilter.type = 'bandpass';
      tFilter.Q.value = 2.0;
    } else {
      tFilter.type = 'highpass';
      tFilter.Q.value = 0.7;
    }
    nodes.push(tFilter);

    const tEnv = ctx.createGain();
    tEnv.gain.setValueAtTime(0.0001, startTime);
    tEnv.gain.linearRampToValueAtTime(params.transient.gain, startTime + params.transient.attack);
    tEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + params.transient.attack + params.transient.decay);
    nodes.push(tEnv);

    tSrc.connect(tFilter);
    tFilter.connect(tEnv);
    tEnv.connect(mixer);
    tSrc.start(startTime);
    tSrc.stop(startTime + totalDuration);
  }

  // === NOISE BURST LAYER ===
  if (params.noiseBurst.enabled) {
    const nBuf = createNoiseBuffer(ctx, params.noiseBurst.type, totalDuration, params.seed + 100, 0.5);
    const nSrc = ctx.createBufferSource();
    nSrc.buffer = nBuf;
    nodes.push(nSrc); sources.push(nSrc);

    const nFilter = ctx.createBiquadFilter();
    nFilter.type = params.noiseBurst.filterType;
    nFilter.frequency.value = params.noiseBurst.filterFreq;
    nFilter.Q.value = params.noiseBurst.filterQ;
    nodes.push(nFilter);

    const nEnv = ctx.createGain();
    nEnv.gain.setValueAtTime(0.0001, startTime);
    nEnv.gain.linearRampToValueAtTime(params.noiseBurst.gain, startTime + params.noiseBurst.attack);
    nEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + params.noiseBurst.attack + params.noiseBurst.decay);
    nodes.push(nEnv);

    nSrc.connect(nFilter);
    nFilter.connect(nEnv);
    nEnv.connect(mixer);
    nSrc.start(startTime);
    nSrc.stop(startTime + totalDuration);
  }

  // === BODY LAYER ===
  if (params.body.enabled) {
    const bOsc = ctx.createOscillator();
    bOsc.type = params.body.waveform;
    bOsc.frequency.setValueAtTime(Math.max(params.body.pitch, 20), startTime);
    bOsc.frequency.exponentialRampToValueAtTime(
      Math.max(params.body.pitchEnd, 20),
      startTime + params.body.attack + params.body.decay
    );
    nodes.push(bOsc); sources.push(bOsc);

    const bFilter = ctx.createBiquadFilter();
    bFilter.type = 'lowpass';
    bFilter.frequency.value = params.body.filterFreq;
    bFilter.Q.value = 0.7;
    nodes.push(bFilter);

    const bEnv = ctx.createGain();
    bEnv.gain.setValueAtTime(0.0001, startTime);
    bEnv.gain.linearRampToValueAtTime(params.body.gain, startTime + params.body.attack);
    bEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + params.body.attack + params.body.decay);
    nodes.push(bEnv);

    bOsc.connect(bFilter);
    bFilter.connect(bEnv);
    bEnv.connect(mixer);
    bOsc.start(startTime);
    bOsc.stop(startTime + totalDuration);
  }

  // === SUB LAYER ===
  if (params.sub.enabled) {
    const sOsc = ctx.createOscillator();
    sOsc.type = params.sub.waveform;
    sOsc.frequency.setValueAtTime(Math.max(params.sub.pitch, 20), startTime);
    sOsc.frequency.exponentialRampToValueAtTime(
      Math.max(params.sub.pitchEnd, 20),
      startTime + params.sub.attack + params.sub.decay
    );
    nodes.push(sOsc); sources.push(sOsc);

    // Sub lowpass: keep only the fundamental and first harmonic
    const sFilter = ctx.createBiquadFilter();
    sFilter.type = 'lowpass';
    sFilter.frequency.value = Math.max(params.sub.pitch * 2.5, 80);
    sFilter.Q.value = 0.7;
    nodes.push(sFilter);

    const sEnv = ctx.createGain();
    sEnv.gain.setValueAtTime(0.0001, startTime);
    sEnv.gain.linearRampToValueAtTime(params.sub.gain, startTime + params.sub.attack);
    sEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + params.sub.attack + params.sub.decay);
    nodes.push(sEnv);

    sOsc.connect(sFilter);
    sFilter.connect(sEnv);
    sEnv.connect(mixer);
    sOsc.start(startTime);
    sOsc.stop(startTime + totalDuration);
  }

  // === POST-MIX CHAIN ===
  let preOut = mixer;

  // === DISTORTION ===
  if (params.distortion.enabled && params.distortion.amount > 0) {
    const ws = ctx.createWaveShaper();
    ws.curve = makeDistortionCurve(params.distortion.amount);
    ws.oversample = '4x';
    nodes.push(ws);

    const dTone = ctx.createBiquadFilter();
    dTone.type = 'lowpass';
    dTone.frequency.value = params.distortion.tone;
    dTone.Q.value = 0.7;
    nodes.push(dTone);

    preOut.connect(ws);
    ws.connect(dTone);
    preOut = dTone;
  }

  // === FILTER SWEEP ===
  if (params.filter.enabled) {
    const fSweep = ctx.createBiquadFilter();
    fSweep.type = params.filter.type;
    fSweep.Q.value = params.filter.Q;
    scheduleCurve(fSweep.frequency, params.filter.freqStart, params.filter.freqEnd, startTime, duration, 'exponential');
    nodes.push(fSweep);

    preOut.connect(fSweep);
    preOut = fSweep;
  }

  // === REVERB ===
  if (params.reverb.enabled) {
    const irBuf = generateIRBuffer(ctx, params.reverb.type);
    const conv = ctx.createConvolver();
    conv.buffer = irBuf;
    nodes.push(conv);

    const dryG = ctx.createGain();
    dryG.gain.value = 1 - params.reverb.mix;
    const wetG = ctx.createGain();
    wetG.gain.value = params.reverb.mix;
    const postMix = ctx.createGain();
    postMix.gain.value = 1.0;
    nodes.push(dryG, wetG, postMix);

    preOut.connect(dryG);
    preOut.connect(conv);
    conv.connect(wetG);
    dryG.connect(postMix);
    wetG.connect(postMix);
    preOut = postMix;
  }

  // === LIMITER ===
  if (params.master.limiterEnabled) {
    const lim = ctx.createDynamicsCompressor();
    lim.threshold.value = params.master.ceiling;
    lim.knee.value = 0;
    lim.ratio.value = 20;
    lim.attack.value = 0.001;
    lim.release.value = 0.01;
    nodes.push(lim);
    preOut.connect(lim);
    preOut = lim;
  }

  // === MASTER ===
  const masterG = ctx.createGain();
  masterG.gain.value = params.master.gain;
  nodes.push(masterG);
  preOut.connect(masterG);

  return { nodes, sources, masterG, totalDuration };
}

// ===================== BRAAM AUDIO ENGINE =====================

function buildBraamGraph(ctx, params, startTime) {
  const nodes = [];
  const sources = [];
  const duration = params.duration;
  const reverbTail = params.reverb.enabled ? getReverbTailDuration(params.reverb.type) : 0;
  const totalDuration = duration + reverbTail + 0.15;

  const mixer = ctx.createGain();
  mixer.gain.value = 1.0;
  nodes.push(mixer);

  // === MULTI-VOICE OSCILLATOR LAYER ===
  if (params.osc.enabled) {
    const voiceCount = params.osc.voices || 4;
    const detuneSpread = params.osc.detune || 25;
    const oscAttack = params.osc.attack;
    const oscRelease = params.osc.release;

    for (let v = 0; v < voiceCount; v++) {
      const osc = ctx.createOscillator();
      osc.type = params.osc.waveform;

      // Spread detune evenly: from -detuneSpread to +detuneSpread
      const detuneVal = voiceCount === 1 ? 0 :
        -detuneSpread + (2 * detuneSpread * v / (voiceCount - 1));
      osc.detune.value = detuneVal;

      // Pitch envelope
      const pitchStart = params.pitch.enabled ? Math.max(params.pitch.start, 20) : 80;
      const pitchEnd = params.pitch.enabled ? Math.max(params.pitch.end, 20) : 80;
      scheduleCurve(osc.frequency, pitchStart, pitchEnd, startTime, duration,
        params.pitch.enabled ? params.pitch.curve : 'exponential');
      nodes.push(osc); sources.push(osc);

      // Per-voice gain with attack/release envelope
      const vGain = ctx.createGain();
      const perVoiceLevel = params.osc.gain / Math.sqrt(voiceCount);
      vGain.gain.setValueAtTime(0.0001, startTime);
      vGain.gain.linearRampToValueAtTime(perVoiceLevel, startTime + oscAttack);
      // Hold at peak until release begins
      const releaseStart = startTime + duration - oscRelease;
      if (releaseStart > startTime + oscAttack) {
        vGain.gain.setValueAtTime(perVoiceLevel, releaseStart);
      }
      vGain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
      nodes.push(vGain);

      // Pan each voice for stereo width
      const pan = ctx.createStereoPanner();
      const panVal = voiceCount === 1 ? 0 :
        (-params.stereo.width + (2 * params.stereo.width * v / (voiceCount - 1)));
      pan.pan.value = panVal;
      nodes.push(pan);

      osc.connect(vGain);
      vGain.connect(pan);
      pan.connect(mixer);
      osc.start(startTime);
      osc.stop(startTime + totalDuration);
    }
  }

  // === NOISE LAYER ===
  if (params.noise.enabled) {
    const nBuf = createNoiseBuffer(ctx, params.noise.type, totalDuration, params.seed + 200, params.stereo.width);
    const nSrc = ctx.createBufferSource();
    nSrc.buffer = nBuf;
    nodes.push(nSrc); sources.push(nSrc);

    const nFilter = ctx.createBiquadFilter();
    nFilter.type = params.noise.filterType;
    nFilter.frequency.value = params.noise.filterFreq;
    nFilter.Q.value = params.noise.filterQ;
    nodes.push(nFilter);

    const nEnv = ctx.createGain();
    nEnv.gain.setValueAtTime(0.0001, startTime);
    nEnv.gain.linearRampToValueAtTime(params.noise.gain, startTime + params.noise.attack);
    const nRelStart = startTime + duration - params.noise.release;
    if (nRelStart > startTime + params.noise.attack) {
      nEnv.gain.setValueAtTime(params.noise.gain, nRelStart);
    }
    nEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    nodes.push(nEnv);

    nSrc.connect(nFilter);
    nFilter.connect(nEnv);
    nEnv.connect(mixer);
    nSrc.start(startTime);
    nSrc.stop(startTime + totalDuration);
  }

  // === SUB LAYER ===
  if (params.sub.enabled) {
    const sOsc = ctx.createOscillator();
    sOsc.type = params.sub.waveform;

    if (params.sub.followPitch && params.pitch.enabled) {
      // Follow the main pitch envelope
      scheduleCurve(sOsc.frequency,
        Math.max(params.pitch.start * 0.5, 20),
        Math.max(params.pitch.end * 0.5, 20),
        startTime, duration, params.pitch.curve);
    } else {
      sOsc.frequency.value = Math.max(params.sub.pitch, 20);
    }
    nodes.push(sOsc); sources.push(sOsc);

    // Sub lowpass to keep it clean
    const sFilter = ctx.createBiquadFilter();
    sFilter.type = 'lowpass';
    sFilter.frequency.value = Math.max((params.sub.followPitch ? params.pitch.start : params.sub.pitch) * 3, 100);
    sFilter.Q.value = 0.7;
    nodes.push(sFilter);

    const sEnv = ctx.createGain();
    sEnv.gain.setValueAtTime(0.0001, startTime);
    sEnv.gain.linearRampToValueAtTime(params.sub.gain, startTime + params.sub.attack);
    const sRelStart = startTime + duration - params.sub.release;
    if (sRelStart > startTime + params.sub.attack) {
      sEnv.gain.setValueAtTime(params.sub.gain, sRelStart);
    }
    sEnv.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    nodes.push(sEnv);

    sOsc.connect(sFilter);
    sFilter.connect(sEnv);
    sEnv.connect(mixer);
    sOsc.start(startTime);
    sOsc.stop(startTime + totalDuration);
  }

  // === POST-MIX CHAIN ===
  let preOut = mixer;

  // === DISTORTION ===
  if (params.distortion.enabled && params.distortion.amount > 0) {
    const ws = ctx.createWaveShaper();
    ws.curve = makeDistortionCurve(params.distortion.amount);
    ws.oversample = '4x';
    nodes.push(ws);

    const dTone = ctx.createBiquadFilter();
    dTone.type = 'lowpass';
    dTone.frequency.value = params.distortion.tone;
    dTone.Q.value = 0.7;
    nodes.push(dTone);

    preOut.connect(ws);
    ws.connect(dTone);
    preOut = dTone;
  }

  // === FILTER ENVELOPE ===
  if (params.filter.enabled) {
    const fSweep = ctx.createBiquadFilter();
    fSweep.type = params.filter.type;
    fSweep.Q.value = params.filter.Q;
    scheduleCurve(fSweep.frequency, params.filter.freqStart, params.filter.freqEnd,
      startTime, duration, params.filter.curve || 'exponential');
    nodes.push(fSweep);

    preOut.connect(fSweep);
    preOut = fSweep;
  }

  // === REVERB ===
  if (params.reverb.enabled) {
    const irBuf = generateIRBuffer(ctx, params.reverb.type);
    const conv = ctx.createConvolver();
    conv.buffer = irBuf;
    nodes.push(conv);

    const dryG = ctx.createGain();
    dryG.gain.value = 1 - params.reverb.mix;
    const wetG = ctx.createGain();
    wetG.gain.value = params.reverb.mix;
    const postMix = ctx.createGain();
    postMix.gain.value = 1.0;
    nodes.push(dryG, wetG, postMix);

    preOut.connect(dryG);
    preOut.connect(conv);
    conv.connect(wetG);
    dryG.connect(postMix);
    wetG.connect(postMix);
    preOut = postMix;
  }

  // === LIMITER ===
  if (params.master.limiterEnabled) {
    const lim = ctx.createDynamicsCompressor();
    lim.threshold.value = params.master.ceiling;
    lim.knee.value = 0;
    lim.ratio.value = 20;
    lim.attack.value = 0.001;
    lim.release.value = 0.01;
    nodes.push(lim);
    preOut.connect(lim);
    preOut = lim;
  }

  // === MASTER ===
  const masterG = ctx.createGain();
  masterG.gain.value = params.master.gain;
  nodes.push(masterG);
  preOut.connect(masterG);

  return { nodes, sources, masterG, totalDuration };
}

async function play(params) {
  stop();
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') await ctx.resume();

  const startTime = ctx.currentTime + 0.05;
  const result = currentMode === 'impact'
    ? buildImpactGraph(ctx, params, startTime)
    : currentMode === 'braam'
    ? buildBraamGraph(ctx, params, startTime)
    : buildGraph(ctx, params, startTime);

  // Hook up analyser for waveform
  analyserNode = ctx.createAnalyser();
  analyserNode.fftSize = 2048;
  result.masterG.connect(analyserNode);
  analyserNode.connect(ctx.destination);

  currentNodes = result.nodes;
  currentSources = result.sources;
  isPlaying = true;
  updateTransportUI();
  startWaveformAnimation();

  // Auto-stop — cancel any previous timer first
  if (autoStopTimer) clearTimeout(autoStopTimer);
  const autoStopMs = result.totalDuration * 1000 + 200;
  autoStopTimer = setTimeout(() => { if (isPlaying) stop(); }, autoStopMs);
}

function stop() {
  if (autoStopTimer) { clearTimeout(autoStopTimer); autoStopTimer = null; }
  if (animFrameId) { cancelAnimationFrame(animFrameId); animFrameId = null; }
  currentSources.forEach(s => { try { s.stop(); } catch (_) {} });
  currentNodes.forEach(n => { try { n.disconnect(); } catch (_) {} });
  if (analyserNode) { try { analyserNode.disconnect(); } catch (_) {} analyserNode = null; }
  currentNodes = [];
  currentSources = [];
  isPlaying = false;
  updateTransportUI();
}

async function renderOffline(params, sampleRate) {
  const reverbTail = params.reverb.enabled ? getReverbTailDuration(params.reverb.type) : 0;
  const totalDuration = params.duration + reverbTail + 0.15;
  const offCtx = new OfflineAudioContext(2, Math.ceil(totalDuration * sampleRate), sampleRate);

  const result = currentMode === 'impact'
    ? buildImpactGraph(offCtx, params, 0)
    : currentMode === 'braam'
    ? buildBraamGraph(offCtx, params, 0)
    : buildGraph(offCtx, params, 0);
  result.masterG.connect(offCtx.destination);

  return offCtx.startRendering();
}

async function exportWAV(params, sampleRate, bitDepth) {
  showStatus('Rendering…');
  try {
    const buf = await renderOffline(params, sampleRate);
    lastRenderedBuffer = buf;
    drawWaveformFromBuffer(buf);
    const wav = encodeWAV(buf, bitDepth);
    const prefix = currentMode === 'impact' ? 'impact' : currentMode === 'braam' ? 'braam' : 'whoosh';
    downloadBlob(new Blob([wav], { type: 'audio/wav' }), `${prefix}_${params.seed}.wav`);
    showStatus('Exported!');
  } catch (e) {
    showStatus('Export error: ' + e.message);
    console.error(e);
  }
}

async function batchExport(params, count, sampleRate, bitDepth) {
  if (typeof JSZip === 'undefined') {
    showStatus('Loading ZIP library…');
    await loadScript('https://cdn.jsdelivr.net/npm/jszip@3/dist/jszip.min.js');
  }
  const zip = new JSZip();
  const rng = new SeededRandom(params.seed);
  for (let i = 0; i < count; i++) {
    showStatus(`Rendering ${i + 1} / ${count}…`);
    const p = batchVary(params, i, rng);
    const buf = await renderOffline(p, sampleRate);
    const wav = encodeWAV(buf, bitDepth);
    const prefix = currentMode === 'impact' ? 'impact' : currentMode === 'braam' ? 'braam' : 'whoosh';
    zip.file(`${prefix}_${p.seed}.wav`, wav);
  }
  showStatus('Creating ZIP…');
  const blob = await zip.generateAsync({ type: 'blob' });
  downloadBlob(blob, `cinesfx_${currentMode}_batch_${count}.zip`);
  showStatus(`Batch of ${count} exported!`);
}

// Produce a perceptually distinct variation of params for batch export.
// Variation index 0 = original (unmodified). Index 1+ get seeded tweaks.
function batchVary(params, index, rng) {
  if (index === 0) return deepMerge(params, { seed: params.seed });

  const vary = (val, pct) => {
    const lo = val * (1 - pct);
    const hi = val * (1 + pct);
    return +(lo + (rng.next() * (hi - lo))).toFixed(4);
  };
  const varyAdd = (val, amount) => +(val + (rng.next() * 2 - 1) * amount).toFixed(4);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const newSeed = params.seed + index * 1000 + Math.floor(rng.next() * 999);

  const p = JSON.parse(JSON.stringify(params));
  p.seed = newSeed;

  // Duration: ±35%
  p.duration = clamp(vary(p.duration, 0.35), 0.01, 15);

  if (currentMode === 'whoosh') {
    // Noise layer
    if (p.noise) {
      p.noise.gain = clamp(vary(p.noise.gain, 0.35), 0.01, 1);
      p.noise.attack = clamp(vary(p.noise.attack, 0.35), 0.001, p.duration);
      p.noise.hold = clamp(vary(p.noise.hold, 0.35), 0, p.duration);
      p.noise.decay = clamp(vary(p.noise.decay, 0.35), 0.01, p.duration);
      p.noise.filterFreqStart = clamp(vary(p.noise.filterFreqStart, 0.35), 20, 20000);
      p.noise.filterFreqEnd = clamp(vary(p.noise.filterFreqEnd, 0.35), 20, 20000);
      p.noise.filterQ = clamp(vary(p.noise.filterQ, 0.35), 0.1, 20);
    }
    // Tonal layer
    if (p.tonal) {
      p.tonal.gain = clamp(vary(p.tonal.gain, 0.35), 0.01, 1);
      p.tonal.pitchStart = clamp(vary(p.tonal.pitchStart, 0.35), 20, 20000);
      p.tonal.pitchEnd = clamp(vary(p.tonal.pitchEnd, 0.35), 20, 20000);
      p.tonal.filterFreq = clamp(vary(p.tonal.filterFreq, 0.35), 20, 20000);
    }
    // Stereo
    if (p.stereo) {
      p.stereo.panStart = clamp(varyAdd(p.stereo.panStart, 0.35), -1, 1);
      p.stereo.panEnd = clamp(varyAdd(p.stereo.panEnd, 0.35), -1, 1);
    }
  } else if (currentMode === 'impact') {
    // Transient
    if (p.transient) {
      p.transient.gain = clamp(vary(p.transient.gain, 0.35), 0.01, 1);
      p.transient.decay = clamp(vary(p.transient.decay, 0.35), 0.001, 1);
      p.transient.filterFreq = clamp(vary(p.transient.filterFreq, 0.35), 200, 20000);
    }
    // Noise burst
    if (p.noiseBurst) {
      p.noiseBurst.gain = clamp(vary(p.noiseBurst.gain, 0.35), 0.01, 1);
      p.noiseBurst.decay = clamp(vary(p.noiseBurst.decay, 0.35), 0.001, 2);
      p.noiseBurst.filterFreq = clamp(vary(p.noiseBurst.filterFreq, 0.35), 100, 20000);
    }
    // Body
    if (p.body) {
      p.body.gain = clamp(vary(p.body.gain, 0.35), 0.01, 1);
      p.body.pitch = clamp(vary(p.body.pitch, 0.35), 20, 2000);
      p.body.pitchEnd = clamp(vary(p.body.pitchEnd, 0.35), 20, 2000);
      p.body.filterFreq = clamp(vary(p.body.filterFreq, 0.35), 100, 20000);
    }
    // Sub
    if (p.sub) {
      p.sub.gain = clamp(vary(p.sub.gain, 0.35), 0.01, 1);
      p.sub.pitch = clamp(vary(p.sub.pitch, 0.35), 20, 200);
      p.sub.pitchEnd = clamp(vary(p.sub.pitchEnd, 0.35), 20, 200);
    }
  } else if (currentMode === 'braam') {
    // Oscillators
    if (p.osc) {
      p.osc.detune = clamp(vary(p.osc.detune, 0.35), 0, 100);
      p.osc.gain = clamp(vary(p.osc.gain, 0.35), 0.01, 1);
      p.osc.attack = clamp(vary(p.osc.attack, 0.35), 0.01, p.duration);
      p.osc.release = clamp(vary(p.osc.release, 0.35), 0.05, p.duration);
    }
    // Pitch
    if (p.pitch) {
      p.pitch.start = clamp(vary(p.pitch.start, 0.35), 20, 2000);
      p.pitch.end = clamp(vary(p.pitch.end, 0.35), 20, 2000);
    }
    // Noise
    if (p.noise) {
      p.noise.gain = clamp(vary(p.noise.gain, 0.35), 0.01, 1);
      p.noise.filterFreq = clamp(vary(p.noise.filterFreq, 0.35), 50, 12000);
    }
    // Sub
    if (p.sub) {
      p.sub.gain = clamp(vary(p.sub.gain, 0.35), 0.01, 1);
      p.sub.pitch = clamp(vary(p.sub.pitch, 0.35), 15, 200);
    }
  }

  // Common: reverb & filter variations (all modes)
  if (p.reverb) {
    p.reverb.mix = clamp(vary(p.reverb.mix, 0.35), 0, 0.95);
  }
  if (p.filter && p.filter.freqStart !== undefined) {
    p.filter.freqStart = clamp(vary(p.filter.freqStart, 0.35), 20, 20000);
    p.filter.freqEnd = clamp(vary(p.filter.freqEnd, 0.35), 20, 20000);
    p.filter.Q = clamp(vary(p.filter.Q, 0.35), 0.1, 20);
  }
  if (p.distortion && p.distortion.amount !== undefined) {
    p.distortion.amount = clamp(vary(p.distortion.amount, 0.35), 0, 1);
  }
  if (p.master) {
    p.master.gain = clamp(vary(p.master.gain, 0.15), 0.1, 1);
  }

  return p;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src; s.onload = resolve; s.onerror = reject;
    document.head.appendChild(s);
  });
}

// ===================== WAVEFORM VISUALIZATION =====================

function startWaveformAnimation() {
  const canvas = $('waveformCanvas');
  if (!canvas) return;
  const cx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const bufLen = analyserNode.frequencyBinCount;
  const data = new Float32Array(bufLen);

  function draw() {
    if (!isPlaying || !analyserNode) return;
    animFrameId = requestAnimationFrame(draw);
    analyserNode.getFloatTimeDomainData(data);

    cx.fillStyle = '#0d1117';
    cx.fillRect(0, 0, W, H);

    // Center line
    const wfColor = currentMode === 'impact' ? '#ff8c00' : '#00d4ff';
    const wfDim = currentMode === 'impact' ? 'rgba(255,140,0,0.15)' : 'rgba(0,212,255,0.15)';
    cx.strokeStyle = wfDim;
    cx.lineWidth = 1;
    cx.beginPath(); cx.moveTo(0, H / 2); cx.lineTo(W, H / 2); cx.stroke();

    // Waveform
    cx.strokeStyle = wfColor;
    cx.lineWidth = 1.5;
    cx.beginPath();
    for (let i = 0; i < bufLen; i++) {
      const x = (i / bufLen) * W;
      const y = ((1 - data[i]) / 2) * H;
      i === 0 ? cx.moveTo(x, y) : cx.lineTo(x, y);
    }
    cx.stroke();
  }
  draw();
}

function drawWaveformFromBuffer(audioBuffer) {
  const canvas = $('waveformCanvas');
  if (!canvas) return;
  const cx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const ch = audioBuffer.getChannelData(0);
  const step = Math.ceil(ch.length / W);
  const wfColor = currentMode === 'impact' ? '#ff8c00' : '#00d4ff';
  const wfDim = currentMode === 'impact' ? 'rgba(255,140,0,0.15)' : 'rgba(0,212,255,0.15)';

  cx.fillStyle = '#0d1117';
  cx.fillRect(0, 0, W, H);

  cx.strokeStyle = wfDim;
  cx.lineWidth = 1;
  cx.beginPath(); cx.moveTo(0, H / 2); cx.lineTo(W, H / 2); cx.stroke();

  cx.strokeStyle = wfColor;
  cx.lineWidth = 1;
  cx.beginPath();
  for (let x = 0; x < W; x++) {
    const start = x * step;
    let mn = 1, mx = -1;
    for (let j = 0; j < step && (start + j) < ch.length; j++) {
      const v = ch[start + j];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    const yTop = ((1 - mx) / 2) * H;
    const yBot = ((1 - mn) / 2) * H;
    cx.moveTo(x, yTop);
    cx.lineTo(x, yBot);
  }
  cx.stroke();
}

function clearWaveform() {
  const canvas = $('waveformCanvas');
  if (!canvas) return;
  const cx = canvas.getContext('2d');
  const wfDim = currentMode === 'impact' ? 'rgba(255,140,0,0.15)' : 'rgba(0,212,255,0.15)';
  cx.fillStyle = '#0d1117';
  cx.fillRect(0, 0, canvas.width, canvas.height);
  cx.strokeStyle = wfDim;
  cx.lineWidth = 1;
  cx.beginPath(); cx.moveTo(0, canvas.height / 2); cx.lineTo(canvas.width, canvas.height / 2); cx.stroke();
}

// ===================== RANDOM GENERATOR =====================

function generateRandomParams() {
  const r = Math.random;
  const pick = arr => arr[Math.floor(r() * arr.length)];
  const rr = (min, max) => min + r() * (max - min);

  // Pick a random whoosh "family" for variety
  const family = pick(['swipe', 'riser', 'drop', 'flyby', 'impact', 'airy', 'sci-fi']);

  const seed = Math.floor(r() * 99999) + 1;
  let duration, pitchDir, panSweep, noiseType, waveform, reverbOn;

  switch (family) {
    case 'swipe':
      duration = rr(0.15, 0.5);
      pitchDir = 'up';
      panSweep = r() > 0.5;
      noiseType = 'white';
      waveform = pick(['sine', 'triangle']);
      reverbOn = r() > 0.6;
      break;
    case 'riser':
      duration = rr(1.0, 4.0);
      pitchDir = 'up';
      panSweep = false;
      noiseType = pick(['white', 'pink']);
      waveform = pick(['sawtooth', 'triangle', 'sine']);
      reverbOn = r() > 0.3;
      break;
    case 'drop':
      duration = rr(0.2, 1.0);
      pitchDir = 'down';
      panSweep = false;
      noiseType = 'white';
      waveform = pick(['sine', 'sawtooth']);
      reverbOn = r() > 0.5;
      break;
    case 'flyby':
      duration = rr(0.6, 2.0);
      pitchDir = 'down';
      panSweep = true;
      noiseType = pick(['white', 'pink']);
      waveform = pick(['sawtooth', 'sine']);
      reverbOn = r() > 0.4;
      break;
    case 'impact':
      duration = rr(0.2, 0.6);
      pitchDir = 'down';
      panSweep = false;
      noiseType = 'white';
      waveform = 'sine';
      reverbOn = r() > 0.4;
      break;
    case 'airy':
      duration = rr(0.5, 2.0);
      pitchDir = pick(['up', 'down']);
      panSweep = r() > 0.5;
      noiseType = 'pink';
      waveform = 'sine';
      reverbOn = r() > 0.3;
      break;
    default: // sci-fi
      duration = rr(0.3, 1.5);
      pitchDir = pick(['up', 'down']);
      panSweep = r() > 0.4;
      noiseType = 'white';
      waveform = pick(['sawtooth', 'square']);
      reverbOn = true;
      break;
  }

  duration = +duration.toFixed(1);
  const tonalEnabled = r() > 0.3;

  // Build envelope proportions
  const atkRatio = rr(0.01, 0.4);
  const holdRatio = rr(0.05, 0.3);
  const decRatio = 1 - atkRatio - holdRatio;

  const nAtk = +(duration * rr(0.01, 0.35)).toFixed(3);
  const nHold = +(duration * rr(0.05, 0.3)).toFixed(3);
  const nDec = +(duration * rr(0.3, 0.65)).toFixed(3);

  const tAtk = +(duration * rr(0.01, 0.25)).toFixed(3);
  const tHold = +(duration * rr(0.03, 0.25)).toFixed(3);
  const tDec = +(duration * rr(0.35, 0.7)).toFixed(3);

  // Frequency ranges
  const nfStart = rr(200, 6000);
  const nfEnd = pitchDir === 'up' ? rr(nfStart, Math.min(nfStart * 5, 15000)) : rr(100, nfStart);
  const tpStart = pitchDir === 'up' ? rr(60, 800) : rr(200, 3000);
  const tpEnd   = pitchDir === 'up' ? rr(tpStart * 1.5, Math.min(tpStart * 8, 10000)) : rr(30, tpStart * 0.5);

  const curve = pick(['linear', 'exponential', 's-curve']);

  const panAmt = panSweep ? rr(0.3, 1.0) : 0;
  const panDir = r() > 0.5 ? 1 : -1;

  return {
    duration,
    seed,
    noise: {
      enabled: true,
      type: noiseType,
      gain: +rr(0.4, 0.9).toFixed(2),
      attack: nAtk,
      hold: nHold,
      decay: nDec,
      filterType: pick(['bandpass', 'lowpass', 'highpass']),
      filterFreqStart: Math.round(nfStart),
      filterFreqEnd: Math.round(nfEnd),
      filterQ: +rr(0.5, 6.0).toFixed(1),
      filterCurve: curve,
    },
    tonal: {
      enabled: tonalEnabled,
      waveform,
      gain: +rr(0.1, 0.4).toFixed(2),
      pitchStart: Math.round(tpStart),
      pitchEnd: Math.round(tpEnd),
      pitchCurve: pick(['linear', 'exponential', 's-curve']),
      attack: tAtk,
      hold: tHold,
      decay: tDec,
      filterType: pick(['lowpass', 'bandpass']),
      filterFreq: Math.round(rr(1500, 10000)),
      filterQ: +rr(0.3, 3.0).toFixed(1),
    },
    stereo: {
      width: +rr(0.2, 1.0).toFixed(2),
      panStart: +(panDir * -panAmt).toFixed(2),
      panEnd: +(panDir * panAmt).toFixed(2),
    },
    reverb: {
      enabled: reverbOn,
      type: pick(['room', 'hall', 'plate']),
      mix: +rr(0.1, 0.45).toFixed(2),
    },
    master: {
      gain: +rr(0.6, 0.9).toFixed(2),
      limiterEnabled: true,
      ceiling: -1.0,
    },
  };
}

// ===================== RANDOM IMPACT GENERATOR =====================

function generateRandomImpactParams() {
  const r = Math.random;
  const pick = arr => arr[Math.floor(r() * arr.length)];
  const rr = (min, max) => min + r() * (max - min);

  const family = pick(['click', 'tap', 'pop', 'knock', 'thump', 'slam', 'boom', 'cinematic']);
  const seed = Math.floor(r() * 99999) + 1;

  let duration, transientGain, transientType, bodyPitch, bodyGain, subOn, distOn, reverbOn;

  switch (family) {
    case 'click':
      duration = rr(0.02, 0.05);
      transientGain = rr(0.7, 0.95);
      transientType = pick(['click', 'tick']);
      bodyPitch = rr(800, 2000);
      bodyGain = rr(0, 0.15);
      subOn = false; distOn = false; reverbOn = false;
      break;
    case 'tap':
      duration = rr(0.04, 0.1);
      transientGain = rr(0.7, 0.9);
      transientType = 'click';
      bodyPitch = rr(400, 1000);
      bodyGain = rr(0.15, 0.35);
      subOn = false; distOn = false; reverbOn = r() > 0.7;
      break;
    case 'pop':
      duration = rr(0.05, 0.12);
      transientGain = rr(0.6, 0.8);
      transientType = pick(['click', 'tick']);
      bodyPitch = rr(300, 600);
      bodyGain = rr(0.3, 0.5);
      subOn = false; distOn = false; reverbOn = r() > 0.6;
      break;
    case 'knock':
      duration = rr(0.1, 0.2);
      transientGain = rr(0.7, 0.85);
      transientType = 'click';
      bodyPitch = rr(200, 400);
      bodyGain = rr(0.4, 0.6);
      subOn = r() > 0.6; distOn = false; reverbOn = r() > 0.4;
      break;
    case 'thump':
      duration = rr(0.15, 0.35);
      transientGain = rr(0.5, 0.7);
      transientType = 'click';
      bodyPitch = rr(100, 200);
      bodyGain = rr(0.5, 0.75);
      subOn = true; distOn = false; reverbOn = r() > 0.4;
      break;
    case 'slam':
      duration = rr(0.2, 0.5);
      transientGain = rr(0.8, 0.95);
      transientType = 'snap';
      bodyPitch = rr(120, 250);
      bodyGain = rr(0.5, 0.7);
      subOn = true; distOn = r() > 0.4; reverbOn = r() > 0.3;
      break;
    case 'boom':
      duration = rr(0.4, 1.0);
      transientGain = rr(0.6, 0.8);
      transientType = pick(['click', 'snap']);
      bodyPitch = rr(60, 120);
      bodyGain = rr(0.6, 0.8);
      subOn = true; distOn = r() > 0.5; reverbOn = true;
      break;
    default: // cinematic
      duration = rr(0.6, 1.5);
      transientGain = rr(0.8, 0.95);
      transientType = 'snap';
      bodyPitch = rr(80, 180);
      bodyGain = rr(0.6, 0.85);
      subOn = true; distOn = true; reverbOn = true;
      break;
  }

  const tDecay = +rr(0.005, Math.min(0.05, duration * 0.3)).toFixed(3);
  const tFreq = Math.round(rr(3000, 10000));

  return {
    duration: +duration.toFixed(2),
    seed,
    transient: {
      enabled: true,
      type: transientType,
      gain: +transientGain.toFixed(2),
      attack: +rr(0.0005, 0.003).toFixed(4),
      decay: tDecay,
      filterFreq: tFreq,
    },
    noiseBurst: {
      enabled: r() > 0.2,
      type: pick(['white', 'pink']),
      gain: +rr(0.2, 0.6).toFixed(2),
      attack: +rr(0.0005, 0.005).toFixed(4),
      decay: +rr(0.01, Math.min(0.2, duration * 0.5)).toFixed(3),
      filterType: pick(['bandpass', 'lowpass', 'highpass']),
      filterFreq: Math.round(rr(800, 5000)),
      filterQ: +rr(0.5, 4.0).toFixed(1),
    },
    body: {
      enabled: bodyGain > 0.05,
      waveform: pick(['sine', 'triangle']),
      gain: +bodyGain.toFixed(2),
      pitch: Math.round(bodyPitch),
      pitchEnd: Math.round(bodyPitch * rr(0.3, 0.6)),
      attack: +rr(0.0005, 0.005).toFixed(4),
      decay: +rr(duration * 0.4, duration * 0.9).toFixed(3),
      filterFreq: Math.round(rr(600, 4000)),
    },
    sub: {
      enabled: subOn,
      waveform: pick(['sine', 'triangle']),
      gain: +rr(0.3, 0.7).toFixed(2),
      pitch: Math.round(rr(30, 70)),
      pitchEnd: Math.round(rr(20, 35)),
      attack: +rr(0.002, 0.01).toFixed(3),
      decay: +rr(duration * 0.5, duration * 1.2).toFixed(3),
    },
    distortion: {
      enabled: distOn,
      amount: +rr(0.1, 0.5).toFixed(2),
      tone: Math.round(rr(1500, 5000)),
    },
    filter: {
      enabled: r() > 0.6,
      type: pick(['lowpass', 'bandpass']),
      freqStart: Math.round(rr(4000, 12000)),
      freqEnd: Math.round(rr(500, 3000)),
      Q: +rr(0.5, 3.0).toFixed(1),
    },
    reverb: {
      enabled: reverbOn,
      type: pick(['room', 'hall', 'plate']),
      mix: +rr(0.08, 0.35).toFixed(2),
    },
    master: {
      gain: +rr(0.7, 0.9).toFixed(2),
      limiterEnabled: true,
      ceiling: -1.0,
    },
  };
}

// ===================== RANDOM BRAAM GENERATOR =====================

function generateRandomBraamParams() {
  const r = Math.random;
  const pick = arr => arr[Math.floor(r() * arr.length)];
  const rr = (min, max) => min + r() * (max - min);

  const family = pick(['braam', 'braam', 'riser', 'riser', 'fall', 'drone', 'stinger', 'transition']);
  const seed = Math.floor(r() * 99999) + 1;

  let duration, voices, detune, waveform, pitchStart, pitchEnd, pitchCurve;
  let oscAttack, oscRelease, oscGain;
  let noiseOn, subOn, distOn, filterOn, reverbType;

  switch (family) {
    case 'braam':
      duration = rr(2.0, 5.0);
      voices = Math.floor(rr(4, 8));
      detune = rr(20, 50);
      waveform = pick(['sawtooth', 'sawtooth', 'square']);
      pitchStart = rr(35, 80);
      pitchEnd = pitchStart + rr(-5, 10);
      pitchCurve = pick(['exponential', 'linear']);
      oscAttack = rr(0.2, 1.0);
      oscRelease = rr(1.5, 3.5);
      oscGain = rr(0.6, 0.85);
      noiseOn = r() > 0.2;
      subOn = true;
      distOn = r() > 0.3;
      filterOn = true;
      reverbType = pick(['hall', 'hall', 'plate']);
      break;
    case 'riser':
      duration = rr(1.5, 8.0);
      voices = Math.floor(rr(3, 7));
      detune = rr(8, 40);
      waveform = pick(['sawtooth', 'sawtooth', 'triangle', 'square']);
      pitchStart = rr(60, 200);
      pitchEnd = pitchStart * rr(2, 8);
      pitchCurve = pick(['exponential', 's-curve']);
      oscAttack = rr(duration * 0.3, duration * 0.7);
      oscRelease = rr(0.5, duration * 0.3);
      oscGain = rr(0.4, 0.75);
      noiseOn = r() > 0.3;
      subOn = r() > 0.5;
      distOn = r() > 0.6;
      filterOn = true;
      reverbType = pick(['plate', 'hall']);
      break;
    case 'fall':
      duration = rr(1.0, 5.0);
      voices = Math.floor(rr(3, 6));
      detune = rr(15, 50);
      waveform = pick(['sawtooth', 'sawtooth', 'square']);
      pitchStart = rr(200, 500);
      pitchEnd = rr(20, 60);
      pitchCurve = pick(['exponential', 's-curve']);
      oscAttack = rr(0.02, 0.1);
      oscRelease = rr(duration * 0.5, duration * 0.9);
      oscGain = rr(0.5, 0.75);
      noiseOn = r() > 0.3;
      subOn = r() > 0.4;
      distOn = r() > 0.5;
      filterOn = true;
      reverbType = pick(['hall', 'room']);
      break;
    case 'drone':
      duration = rr(5.0, 12.0);
      voices = Math.floor(rr(5, 8));
      detune = rr(30, 80);
      waveform = pick(['sawtooth', 'triangle']);
      pitchStart = rr(30, 60);
      pitchEnd = pitchStart + rr(-3, 3);
      pitchCurve = 'linear';
      oscAttack = rr(2.0, duration * 0.4);
      oscRelease = rr(2.0, duration * 0.4);
      oscGain = rr(0.4, 0.6);
      noiseOn = true;
      subOn = true;
      distOn = r() > 0.5;
      filterOn = true;
      reverbType = 'hall';
      break;
    case 'stinger':
      duration = rr(0.8, 2.0);
      voices = Math.floor(rr(5, 8));
      detune = rr(25, 45);
      waveform = pick(['sawtooth', 'square']);
      pitchStart = rr(50, 100);
      pitchEnd = pitchStart * rr(0.85, 1.0);
      pitchCurve = 'exponential';
      oscAttack = rr(0.02, 0.1);
      oscRelease = rr(0.6, 1.5);
      oscGain = rr(0.7, 0.9);
      noiseOn = r() > 0.3;
      subOn = true;
      distOn = r() > 0.3;
      filterOn = true;
      reverbType = pick(['hall', 'plate']);
      break;
    default: // transition
      duration = rr(0.8, 2.0);
      voices = Math.floor(rr(3, 5));
      detune = rr(10, 30);
      waveform = pick(['sawtooth', 'triangle', 'square']);
      const goUp = r() > 0.5;
      if (goUp) {
        pitchStart = rr(100, 250);
        pitchEnd = pitchStart * rr(2, 5);
      } else {
        pitchStart = rr(300, 600);
        pitchEnd = rr(40, 100);
      }
      pitchCurve = 'exponential';
      oscAttack = goUp ? rr(0.3, duration * 0.7) : rr(0.02, 0.1);
      oscRelease = goUp ? rr(0.2, 0.5) : rr(0.5, duration * 0.8);
      oscGain = rr(0.5, 0.7);
      noiseOn = r() > 0.3;
      subOn = r() > 0.6;
      distOn = r() > 0.6;
      filterOn = r() > 0.3;
      reverbType = pick(['plate', 'room', 'hall']);
      break;
  }

  const subPitch = Math.round(rr(20, 50));

  return {
    duration: +duration.toFixed(1),
    seed,
    osc: {
      enabled: true,
      waveform,
      voices,
      detune: Math.round(detune),
      gain: +oscGain.toFixed(2),
      attack: +oscAttack.toFixed(2),
      release: +oscRelease.toFixed(2),
    },
    pitch: {
      enabled: true,
      start: Math.round(pitchStart),
      end: Math.round(pitchEnd),
      curve: pitchCurve,
    },
    noise: {
      enabled: noiseOn,
      type: pick(['pink', 'white']),
      gain: +rr(0.1, 0.4).toFixed(2),
      attack: +rr(0.2, Math.min(2.0, duration * 0.4)).toFixed(2),
      release: +rr(0.5, Math.min(3.0, duration * 0.5)).toFixed(2),
      filterType: pick(['lowpass', 'bandpass', 'highpass']),
      filterFreq: Math.round(rr(400, 3000)),
      filterQ: +rr(0.5, 2.5).toFixed(1),
    },
    sub: {
      enabled: subOn,
      waveform: pick(['sine', 'triangle']),
      gain: +rr(0.3, 0.7).toFixed(2),
      pitch: subPitch,
      followPitch: r() > 0.5,
      attack: +rr(0.1, Math.min(1.5, duration * 0.3)).toFixed(2),
      release: +rr(1.0, Math.min(4.0, duration * 0.8)).toFixed(2),
    },
    filter: {
      enabled: filterOn,
      type: pick(['lowpass', 'bandpass']),
      freqStart: Math.round(rr(100, 1000)),
      freqEnd: Math.round(rr(1500, 8000)),
      Q: +rr(0.5, 3.0).toFixed(1),
      curve: pick(['exponential', 's-curve']),
    },
    distortion: {
      enabled: distOn,
      amount: +rr(0.1, 0.45).toFixed(2),
      tone: Math.round(rr(800, 2500)),
    },
    stereo: {
      width: +rr(0.3, 0.9).toFixed(2),
    },
    reverb: {
      enabled: true,
      type: reverbType,
      mix: +rr(0.2, 0.5).toFixed(2),
    },
    master: {
      gain: +rr(0.7, 0.88).toFixed(2),
      limiterEnabled: true,
      ceiling: -1.0,
    },
  };
}

// ===================== UI =====================

let currentPresetIndex = 0;
let activeTag = null;

function getParamsFromUI() {
  return {
    duration: parseFloat($('duration').value),
    seed: parseInt($('seed').value) || 12345,
    noise: {
      enabled: $('noiseEnabled').checked,
      type: $('noiseType').value,
      gain: parseFloat($('noiseGain').value),
      attack: parseFloat($('noiseAttack').value),
      hold: parseFloat($('noiseHold').value),
      decay: parseFloat($('noiseDecay').value),
      filterType: $('noiseFilterType').value,
      filterFreqStart: sliderToFreq(parseFloat($('noiseFilterFreqStart').value)),
      filterFreqEnd: sliderToFreq(parseFloat($('noiseFilterFreqEnd').value)),
      filterQ: parseFloat($('noiseFilterQ').value),
      filterCurve: $('noiseFilterCurve').value,
    },
    tonal: {
      enabled: $('tonalEnabled').checked,
      waveform: $('tonalWaveform').value,
      gain: parseFloat($('tonalGain').value),
      pitchStart: sliderToFreq(parseFloat($('tonalPitchStart').value)),
      pitchEnd: sliderToFreq(parseFloat($('tonalPitchEnd').value)),
      pitchCurve: $('tonalPitchCurve').value,
      attack: parseFloat($('tonalAttack').value),
      hold: parseFloat($('tonalHold').value),
      decay: parseFloat($('tonalDecay').value),
      filterType: $('tonalFilterType').value,
      filterFreq: sliderToFreq(parseFloat($('tonalFilterFreq').value)),
      filterQ: parseFloat($('tonalFilterQ').value),
    },
    stereo: {
      width: parseFloat($('stereoWidth').value),
      panStart: parseFloat($('stereoPanStart').value),
      panEnd: parseFloat($('stereoPanEnd').value),
    },
    reverb: {
      enabled: $('reverbEnabled').checked,
      type: $('reverbType').value,
      mix: parseFloat($('reverbMix').value),
    },
    master: {
      gain: parseFloat($('masterGain').value),
      limiterEnabled: $('limiterEnabled').checked,
      ceiling: parseFloat($('masterCeiling').value),
    },
  };
}

function setUIFromParams(params) {
  $('duration').value = params.duration;
  $('durationVal').textContent = params.duration.toFixed(1) + 's';
  $('seed').value = params.seed;

  // Noise
  $('noiseEnabled').checked = params.noise.enabled;
  $('noiseType').value = params.noise.type;
  $('noiseGain').value = params.noise.gain;
  $('noiseGainVal').textContent = Math.round(params.noise.gain * 100) + '%';
  $('noiseAttack').value = params.noise.attack;
  $('noiseAttackVal').textContent = params.noise.attack.toFixed(2) + 's';
  $('noiseHold').value = params.noise.hold;
  $('noiseHoldVal').textContent = params.noise.hold.toFixed(2) + 's';
  $('noiseDecay').value = params.noise.decay;
  $('noiseDecayVal').textContent = params.noise.decay.toFixed(2) + 's';
  $('noiseFilterType').value = params.noise.filterType;
  $('noiseFilterFreqStart').value = freqToSlider(params.noise.filterFreqStart);
  $('noiseFilterFreqStartVal').textContent = formatFreq(params.noise.filterFreqStart);
  $('noiseFilterFreqEnd').value = freqToSlider(params.noise.filterFreqEnd);
  $('noiseFilterFreqEndVal').textContent = formatFreq(params.noise.filterFreqEnd);
  $('noiseFilterQ').value = params.noise.filterQ;
  $('noiseFilterQVal').textContent = params.noise.filterQ.toFixed(1);
  $('noiseFilterCurve').value = params.noise.filterCurve;

  toggleSection('noiseSection', params.noise.enabled);

  // Tonal
  $('tonalEnabled').checked = params.tonal.enabled;
  $('tonalWaveform').value = params.tonal.waveform;
  $('tonalGain').value = params.tonal.gain;
  $('tonalGainVal').textContent = Math.round(params.tonal.gain * 100) + '%';
  $('tonalPitchStart').value = freqToSlider(params.tonal.pitchStart);
  $('tonalPitchStartVal').textContent = formatFreq(params.tonal.pitchStart);
  $('tonalPitchEnd').value = freqToSlider(params.tonal.pitchEnd);
  $('tonalPitchEndVal').textContent = formatFreq(params.tonal.pitchEnd);
  $('tonalPitchCurve').value = params.tonal.pitchCurve;
  $('tonalAttack').value = params.tonal.attack;
  $('tonalAttackVal').textContent = params.tonal.attack.toFixed(2) + 's';
  $('tonalHold').value = params.tonal.hold;
  $('tonalHoldVal').textContent = params.tonal.hold.toFixed(2) + 's';
  $('tonalDecay').value = params.tonal.decay;
  $('tonalDecayVal').textContent = params.tonal.decay.toFixed(2) + 's';
  $('tonalFilterType').value = params.tonal.filterType;
  $('tonalFilterFreq').value = freqToSlider(params.tonal.filterFreq);
  $('tonalFilterFreqVal').textContent = formatFreq(params.tonal.filterFreq);
  $('tonalFilterQ').value = params.tonal.filterQ;
  $('tonalFilterQVal').textContent = params.tonal.filterQ.toFixed(1);

  toggleSection('tonalSection', params.tonal.enabled);

  // Stereo
  $('stereoWidth').value = params.stereo.width;
  $('stereoWidthVal').textContent = Math.round(params.stereo.width * 100) + '%';
  $('stereoPanStart').value = params.stereo.panStart;
  $('stereoPanStartVal').textContent = formatPan(params.stereo.panStart);
  $('stereoPanEnd').value = params.stereo.panEnd;
  $('stereoPanEndVal').textContent = formatPan(params.stereo.panEnd);

  // Reverb
  $('reverbEnabled').checked = params.reverb.enabled;
  $('reverbType').value = params.reverb.type;
  $('reverbMix').value = params.reverb.mix;
  $('reverbMixVal').textContent = Math.round(params.reverb.mix * 100) + '%';
  toggleSection('reverbSection', params.reverb.enabled);

  // Master
  $('masterGain').value = params.master.gain;
  $('masterGainVal').textContent = Math.round(params.master.gain * 100) + '%';
  $('limiterEnabled').checked = params.master.limiterEnabled;
  $('masterCeiling').value = params.master.ceiling;
  $('masterCeilingVal').textContent = params.master.ceiling.toFixed(1) + ' dB';
}

// ===================== IMPACT UI =====================

function getImpactParamsFromUI() {
  return {
    duration: parseFloat($('impDuration').value),
    seed: parseInt($('impSeed').value) || 42000,
    transient: {
      enabled: $('impTransientEnabled').checked,
      type: $('impTransientType').value,
      gain: parseFloat($('impTransientGain').value),
      attack: parseFloat($('impTransientAttack').value),
      decay: parseFloat($('impTransientDecay').value),
      filterFreq: sliderToFreq(parseFloat($('impTransientFreq').value)),
    },
    noiseBurst: {
      enabled: $('impNoiseEnabled').checked,
      type: $('impNoiseType').value,
      gain: parseFloat($('impNoiseGain').value),
      attack: parseFloat($('impNoiseAttack').value),
      decay: parseFloat($('impNoiseDecay').value),
      filterType: $('impNoiseFilterType').value,
      filterFreq: sliderToFreq(parseFloat($('impNoiseFilterFreq').value)),
      filterQ: parseFloat($('impNoiseFilterQ').value),
    },
    body: {
      enabled: $('impBodyEnabled').checked,
      waveform: $('impBodyWaveform').value,
      gain: parseFloat($('impBodyGain').value),
      pitch: sliderToFreq(parseFloat($('impBodyPitch').value)),
      pitchEnd: sliderToFreq(parseFloat($('impBodyPitchEnd').value)),
      attack: parseFloat($('impBodyAttack').value),
      decay: parseFloat($('impBodyDecay').value),
      filterFreq: sliderToFreq(parseFloat($('impBodyFilterFreq').value)),
    },
    sub: {
      enabled: $('impSubEnabled').checked,
      waveform: $('impSubWaveform').value,
      gain: parseFloat($('impSubGain').value),
      pitch: sliderToFreq(parseFloat($('impSubPitch').value)),
      pitchEnd: sliderToFreq(parseFloat($('impSubPitchEnd').value)),
      attack: parseFloat($('impSubAttack').value),
      decay: parseFloat($('impSubDecay').value),
    },
    distortion: {
      enabled: $('impDistortionEnabled').checked,
      amount: parseFloat($('impDistortionAmount').value),
      tone: sliderToFreq(parseFloat($('impDistortionTone').value)),
    },
    filter: {
      enabled: $('impFilterEnabled').checked,
      type: $('impFilterType').value,
      freqStart: sliderToFreq(parseFloat($('impFilterFreqStart').value)),
      freqEnd: sliderToFreq(parseFloat($('impFilterFreqEnd').value)),
      Q: parseFloat($('impFilterQ').value),
    },
    reverb: {
      enabled: $('impReverbEnabled').checked,
      type: $('impReverbType').value,
      mix: parseFloat($('impReverbMix').value),
    },
    master: {
      gain: parseFloat($('impMasterGain').value),
      limiterEnabled: $('impLimiterEnabled').checked,
      ceiling: parseFloat($('impMasterCeiling').value),
    },
  };
}

function setImpactUIFromParams(params) {
  $('impDuration').value = params.duration;
  $('impDurationVal').textContent = params.duration.toFixed(2) + 's';
  $('impSeed').value = params.seed;

  // Transient
  $('impTransientEnabled').checked = params.transient.enabled;
  $('impTransientType').value = params.transient.type;
  $('impTransientGain').value = params.transient.gain;
  $('impTransientGainVal').textContent = Math.round(params.transient.gain * 100) + '%';
  $('impTransientAttack').value = params.transient.attack;
  $('impTransientAttackVal').textContent = (params.transient.attack * 1000).toFixed(1) + 'ms';
  $('impTransientDecay').value = params.transient.decay;
  $('impTransientDecayVal').textContent = (params.transient.decay * 1000).toFixed(0) + 'ms';
  $('impTransientFreq').value = freqToSlider(params.transient.filterFreq);
  $('impTransientFreqVal').textContent = formatFreq(params.transient.filterFreq);
  toggleSection('impTransientSection', params.transient.enabled);

  // Noise Burst
  $('impNoiseEnabled').checked = params.noiseBurst.enabled;
  $('impNoiseType').value = params.noiseBurst.type;
  $('impNoiseGain').value = params.noiseBurst.gain;
  $('impNoiseGainVal').textContent = Math.round(params.noiseBurst.gain * 100) + '%';
  $('impNoiseAttack').value = params.noiseBurst.attack;
  $('impNoiseAttackVal').textContent = (params.noiseBurst.attack * 1000).toFixed(1) + 'ms';
  $('impNoiseDecay').value = params.noiseBurst.decay;
  $('impNoiseDecayVal').textContent = (params.noiseBurst.decay * 1000).toFixed(0) + 'ms';
  $('impNoiseFilterType').value = params.noiseBurst.filterType;
  $('impNoiseFilterFreq').value = freqToSlider(params.noiseBurst.filterFreq);
  $('impNoiseFilterFreqVal').textContent = formatFreq(params.noiseBurst.filterFreq);
  $('impNoiseFilterQ').value = params.noiseBurst.filterQ;
  $('impNoiseFilterQVal').textContent = params.noiseBurst.filterQ.toFixed(1);
  toggleSection('impNoiseSection', params.noiseBurst.enabled);

  // Body
  $('impBodyEnabled').checked = params.body.enabled;
  $('impBodyWaveform').value = params.body.waveform;
  $('impBodyGain').value = params.body.gain;
  $('impBodyGainVal').textContent = Math.round(params.body.gain * 100) + '%';
  $('impBodyPitch').value = freqToSlider(params.body.pitch);
  $('impBodyPitchVal').textContent = formatFreq(params.body.pitch);
  $('impBodyPitchEnd').value = freqToSlider(params.body.pitchEnd);
  $('impBodyPitchEndVal').textContent = formatFreq(params.body.pitchEnd);
  $('impBodyAttack').value = params.body.attack;
  $('impBodyAttackVal').textContent = (params.body.attack * 1000).toFixed(1) + 'ms';
  $('impBodyDecay').value = params.body.decay;
  $('impBodyDecayVal').textContent = (params.body.decay * 1000).toFixed(0) + 'ms';
  $('impBodyFilterFreq').value = freqToSlider(params.body.filterFreq);
  $('impBodyFilterFreqVal').textContent = formatFreq(params.body.filterFreq);
  toggleSection('impBodySection', params.body.enabled);

  // Sub
  $('impSubEnabled').checked = params.sub.enabled;
  $('impSubWaveform').value = params.sub.waveform;
  $('impSubGain').value = params.sub.gain;
  $('impSubGainVal').textContent = Math.round(params.sub.gain * 100) + '%';
  $('impSubPitch').value = freqToSlider(params.sub.pitch);
  $('impSubPitchVal').textContent = formatFreq(params.sub.pitch);
  $('impSubPitchEnd').value = freqToSlider(params.sub.pitchEnd);
  $('impSubPitchEndVal').textContent = formatFreq(params.sub.pitchEnd);
  $('impSubAttack').value = params.sub.attack;
  $('impSubAttackVal').textContent = (params.sub.attack * 1000).toFixed(1) + 'ms';
  $('impSubDecay').value = params.sub.decay;
  $('impSubDecayVal').textContent = (params.sub.decay * 1000).toFixed(0) + 'ms';
  toggleSection('impSubSection', params.sub.enabled);

  // Distortion
  $('impDistortionEnabled').checked = params.distortion.enabled;
  $('impDistortionAmount').value = params.distortion.amount;
  $('impDistortionAmountVal').textContent = Math.round(params.distortion.amount * 100) + '%';
  $('impDistortionTone').value = freqToSlider(params.distortion.tone);
  $('impDistortionToneVal').textContent = formatFreq(params.distortion.tone);
  toggleSection('impDistortionSection', params.distortion.enabled);

  // Filter
  $('impFilterEnabled').checked = params.filter.enabled;
  $('impFilterType').value = params.filter.type;
  $('impFilterFreqStart').value = freqToSlider(params.filter.freqStart);
  $('impFilterFreqStartVal').textContent = formatFreq(params.filter.freqStart);
  $('impFilterFreqEnd').value = freqToSlider(params.filter.freqEnd);
  $('impFilterFreqEndVal').textContent = formatFreq(params.filter.freqEnd);
  $('impFilterQ').value = params.filter.Q;
  $('impFilterQVal').textContent = params.filter.Q.toFixed(1);
  toggleSection('impFilterSection', params.filter.enabled);

  // Reverb
  $('impReverbEnabled').checked = params.reverb.enabled;
  $('impReverbType').value = params.reverb.type;
  $('impReverbMix').value = params.reverb.mix;
  $('impReverbMixVal').textContent = Math.round(params.reverb.mix * 100) + '%';
  toggleSection('impReverbSection', params.reverb.enabled);

  // Master
  $('impMasterGain').value = params.master.gain;
  $('impMasterGainVal').textContent = Math.round(params.master.gain * 100) + '%';
  $('impLimiterEnabled').checked = params.master.limiterEnabled;
  $('impMasterCeiling').value = params.master.ceiling;
  $('impMasterCeilingVal').textContent = params.master.ceiling.toFixed(1) + ' dB';
}

// ===================== BRAAM UI =====================

function getBraamParamsFromUI() {
  return {
    duration: parseFloat($('brmDuration').value),
    seed: parseInt($('brmSeed').value) || 60000,
    osc: {
      enabled: $('brmOscEnabled').checked,
      waveform: $('brmOscWaveform').value,
      voices: parseInt($('brmOscVoices').value),
      detune: parseFloat($('brmOscDetune').value),
      gain: parseFloat($('brmOscGain').value),
      attack: parseFloat($('brmOscAttack').value),
      release: parseFloat($('brmOscRelease').value),
    },
    pitch: {
      enabled: $('brmPitchEnabled').checked,
      start: parseFloat($('brmPitchStart').value),
      end: parseFloat($('brmPitchEnd').value),
      curve: $('brmPitchCurve').value,
    },
    noise: {
      enabled: $('brmNoiseEnabled').checked,
      type: $('brmNoiseType').value,
      gain: parseFloat($('brmNoiseGain').value),
      attack: parseFloat($('brmNoiseAttack').value),
      release: parseFloat($('brmNoiseRelease').value),
      filterType: $('brmNoiseFilterType').value,
      filterFreq: parseFloat($('brmNoiseFilterFreq').value),
      filterQ: parseFloat($('brmNoiseFilterQ').value),
    },
    sub: {
      enabled: $('brmSubEnabled').checked,
      waveform: $('brmSubWaveform').value,
      gain: parseFloat($('brmSubGain').value),
      pitch: parseFloat($('brmSubPitch').value),
      followPitch: $('brmSubFollowPitch').checked,
      attack: parseFloat($('brmSubAttack').value),
      release: parseFloat($('brmSubRelease').value),
    },
    filter: {
      enabled: $('brmFilterEnabled').checked,
      type: $('brmFilterType').value,
      freqStart: parseFloat($('brmFilterFreqStart').value),
      freqEnd: parseFloat($('brmFilterFreqEnd').value),
      Q: parseFloat($('brmFilterQ').value),
      curve: $('brmFilterCurve').value,
    },
    distortion: {
      enabled: $('brmDistortionEnabled').checked,
      amount: parseFloat($('brmDistortionAmount').value),
      tone: parseFloat($('brmDistortionTone').value),
    },
    stereo: {
      width: parseFloat($('brmStereoWidth').value),
    },
    reverb: {
      enabled: $('brmReverbEnabled').checked,
      type: $('brmReverbType').value,
      mix: parseFloat($('brmReverbMix').value),
    },
    master: {
      gain: parseFloat($('brmMasterGain').value),
      limiterEnabled: $('brmLimiterEnabled').checked,
      ceiling: parseFloat($('brmMasterCeiling').value),
    },
  };
}

function setBraamUIFromParams(params) {
  $('brmDuration').value = params.duration;
  $('brmDurationVal').textContent = params.duration.toFixed(1) + 's';
  $('brmSeed').value = params.seed;

  // Oscillators
  $('brmOscEnabled').checked = params.osc.enabled;
  $('brmOscWaveform').value = params.osc.waveform;
  $('brmOscVoices').value = params.osc.voices;
  $('brmOscVoicesVal').textContent = params.osc.voices;
  $('brmOscDetune').value = params.osc.detune;
  $('brmOscDetuneVal').textContent = Math.round(params.osc.detune) + '¢';
  $('brmOscGain').value = params.osc.gain;
  $('brmOscGainVal').textContent = Math.round(params.osc.gain * 100) + '%';
  $('brmOscAttack').value = params.osc.attack;
  $('brmOscAttackVal').textContent = params.osc.attack.toFixed(2) + 's';
  $('brmOscRelease').value = params.osc.release;
  $('brmOscReleaseVal').textContent = params.osc.release.toFixed(2) + 's';
  toggleSection('brmOscSection', params.osc.enabled);

  // Pitch
  $('brmPitchEnabled').checked = params.pitch.enabled;
  $('brmPitchStart').value = params.pitch.start;
  $('brmPitchStartVal').textContent = Math.round(params.pitch.start) + ' Hz';
  $('brmPitchEnd').value = params.pitch.end;
  $('brmPitchEndVal').textContent = Math.round(params.pitch.end) + ' Hz';
  $('brmPitchCurve').value = params.pitch.curve;
  toggleSection('brmPitchSection', params.pitch.enabled);

  // Noise
  $('brmNoiseEnabled').checked = params.noise.enabled;
  $('brmNoiseType').value = params.noise.type;
  $('brmNoiseGain').value = params.noise.gain;
  $('brmNoiseGainVal').textContent = Math.round(params.noise.gain * 100) + '%';
  $('brmNoiseAttack').value = params.noise.attack;
  $('brmNoiseAttackVal').textContent = params.noise.attack.toFixed(2) + 's';
  $('brmNoiseRelease').value = params.noise.release;
  $('brmNoiseReleaseVal').textContent = params.noise.release.toFixed(2) + 's';
  $('brmNoiseFilterType').value = params.noise.filterType;
  $('brmNoiseFilterFreq').value = params.noise.filterFreq;
  $('brmNoiseFilterFreqVal').textContent = Math.round(params.noise.filterFreq) + ' Hz';
  $('brmNoiseFilterQ').value = params.noise.filterQ;
  $('brmNoiseFilterQVal').textContent = params.noise.filterQ.toFixed(1);
  toggleSection('brmNoiseSection', params.noise.enabled);

  // Sub
  $('brmSubEnabled').checked = params.sub.enabled;
  $('brmSubWaveform').value = params.sub.waveform;
  $('brmSubGain').value = params.sub.gain;
  $('brmSubGainVal').textContent = Math.round(params.sub.gain * 100) + '%';
  $('brmSubPitch').value = params.sub.pitch;
  $('brmSubPitchVal').textContent = Math.round(params.sub.pitch) + ' Hz';
  $('brmSubFollowPitch').checked = params.sub.followPitch;
  $('brmSubAttack').value = params.sub.attack;
  $('brmSubAttackVal').textContent = params.sub.attack.toFixed(2) + 's';
  $('brmSubRelease').value = params.sub.release;
  $('brmSubReleaseVal').textContent = params.sub.release.toFixed(2) + 's';
  toggleSection('brmSubSection', params.sub.enabled);

  // Filter
  $('brmFilterEnabled').checked = params.filter.enabled;
  $('brmFilterType').value = params.filter.type;
  $('brmFilterFreqStart').value = params.filter.freqStart;
  $('brmFilterFreqStartVal').textContent = Math.round(params.filter.freqStart) + ' Hz';
  $('brmFilterFreqEnd').value = params.filter.freqEnd;
  $('brmFilterFreqEndVal').textContent = Math.round(params.filter.freqEnd) + ' Hz';
  $('brmFilterQ').value = params.filter.Q;
  $('brmFilterQVal').textContent = params.filter.Q.toFixed(1);
  $('brmFilterCurve').value = params.filter.curve;
  toggleSection('brmFilterSection', params.filter.enabled);

  // Distortion
  $('brmDistortionEnabled').checked = params.distortion.enabled;
  $('brmDistortionAmount').value = params.distortion.amount;
  $('brmDistortionAmountVal').textContent = Math.round(params.distortion.amount * 100) + '%';
  $('brmDistortionTone').value = params.distortion.tone;
  $('brmDistortionToneVal').textContent = Math.round(params.distortion.tone) + ' Hz';
  toggleSection('brmDistortionSection', params.distortion.enabled);

  // Stereo
  $('brmStereoWidth').value = params.stereo.width;
  $('brmStereoWidthVal').textContent = Math.round(params.stereo.width * 100) + '%';

  // Reverb
  $('brmReverbEnabled').checked = params.reverb.enabled;
  $('brmReverbType').value = params.reverb.type;
  $('brmReverbMix').value = params.reverb.mix;
  $('brmReverbMixVal').textContent = Math.round(params.reverb.mix * 100) + '%';
  toggleSection('brmReverbSection', params.reverb.enabled);

  // Master
  $('brmMasterGain').value = params.master.gain;
  $('brmMasterGainVal').textContent = Math.round(params.master.gain * 100) + '%';
  $('brmLimiterEnabled').checked = params.master.limiterEnabled;
  $('brmMasterCeiling').value = params.master.ceiling;
  $('brmMasterCeilingVal').textContent = params.master.ceiling.toFixed(1) + ' dB';
}

function getCurrentParams() {
  return currentMode === 'impact' ? getImpactParamsFromUI()
    : currentMode === 'braam' ? getBraamParamsFromUI()
    : getParamsFromUI();
}

// ===================== MODE SWITCHING =====================

function switchMode(mode) {
  if (mode === currentMode) return;
  stop();
  currentMode = mode;

  // Toggle panels
  const whooshPanel = $('whooshPanel');
  const impactPanel = $('impactPanel');
  const braamPanel = $('braamPanel');
  if (whooshPanel) whooshPanel.style.display = mode === 'whoosh' ? '' : 'none';
  if (impactPanel) impactPanel.style.display = mode === 'impact' ? '' : 'none';
  if (braamPanel) braamPanel.style.display = mode === 'braam' ? '' : 'none';

  // Toggle body class for accent colors
  document.body.classList.toggle('impact-mode', mode === 'impact');
  document.body.classList.toggle('braam-mode', mode === 'braam');

  // Update mode toggle buttons
  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });

  // Update header
  const logoIcon = document.querySelector('.logo-icon');
  const logoText = document.querySelector('.logo span');
  if (mode === 'impact') {
    if (logoIcon) logoIcon.textContent = '\uD83C\uDFAC';
    if (logoText) logoText.innerHTML = 'Cine SFX <span class="logo-accent">Studio</span>';
    document.title = 'Cine SFX Studio — Impact';
  } else if (mode === 'braam') {
    if (logoIcon) logoIcon.textContent = '\uD83C\uDFAC';
    if (logoText) logoText.innerHTML = 'Cine SFX <span class="logo-accent">Studio</span>';
    document.title = 'Cine SFX Studio — Braam';
  } else {
    if (logoIcon) logoIcon.textContent = '\uD83C\uDFAC';
    if (logoText) logoText.innerHTML = 'Cine SFX <span class="logo-accent">Studio</span>';
    document.title = 'Cine SFX Studio — Whoosh';
  }

  // Rebuild presets for new mode
  currentPresetIndex = 0;
  activeTag = null;
  buildTagBar();
  buildPresetList('', null);
  if ($('presetSearch')) $('presetSearch').value = '';

  // Load first preset of the new mode
  loadPreset(0);
  clearWaveform();
}

function formatPan(v) {
  if (Math.abs(v) < 0.01) return 'C';
  return v < 0 ? Math.round(Math.abs(v) * 100) + '% L' : Math.round(v * 100) + '% R';
}

function toggleSection(sectionId, enabled) {
  const sec = $(sectionId);
  if (!sec) return;
  const controls = sec.querySelectorAll('.section-controls');
  controls.forEach(c => c.style.opacity = enabled ? '1' : '0.4');
}

function showStatus(msg) {
  const el = $('statusMsg');
  if (el) {
    el.textContent = msg;
    el.classList.add('visible');
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => el.classList.remove('visible'), 3000);
  }
}

function updateTransportUI() {
  const playBtn = $('playBtn');
  const stopBtn = $('stopBtn');
  if (playBtn) playBtn.disabled = isPlaying;
  if (stopBtn) stopBtn.disabled = !isPlaying;
}

// ---- Custom presets (localStorage) ----

const CUSTOM_STORAGE_KEY = 'cinesfx_custom_presets';

function loadCustomPresets() {
  try {
    const raw = localStorage.getItem(CUSTOM_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (_) { return []; }
}

function saveCustomPresets(presets) {
  localStorage.setItem(CUSTOM_STORAGE_KEY, JSON.stringify(presets));
}

function saveCurrentAsPreset() {
  const name = prompt('Preset name:');
  if (!name || !name.trim()) return;
  const params = getCurrentParams();
  const customs = loadCustomPresets();
  customs.push({ name: name.trim(), tags: ['custom'], params, mode: currentMode });
  saveCustomPresets(customs);
  buildTagBar();
  buildPresetList($('presetSearch')?.value, activeTag);
  showStatus(`Saved: ${name.trim()}`);
}

function deleteCustomPreset(customIdx) {
  const customs = loadCustomPresets();
  if (!customs[customIdx]) return;
  const name = customs[customIdx].name;
  if (!confirm(`Delete custom preset "${name}"?`)) return;
  customs.splice(customIdx, 1);
  saveCustomPresets(customs);
  buildTagBar();
  buildPresetList($('presetSearch')?.value, activeTag);
  showStatus(`Deleted: ${name}`);
}

// ---- Preset browser ----

function getAllPresets() {
  const builtIn = currentMode === 'impact' ? IMPACT_PRESETS : currentMode === 'braam' ? BRAAM_PRESETS : PRESETS;
  const customs = loadCustomPresets().filter(p => (p.mode || 'whoosh') === currentMode);
  return [...builtIn, ...customs];
}

function buildPresetList(filter, tag) {
  const list = $('presetList');
  if (!list) return;
  list.innerHTML = '';

  const lowerFilter = (filter || '').toLowerCase();
  const allCustoms = loadCustomPresets();
  // Build mode-filtered customs with their original indices for deletion
  const customs = allCustoms
    .map((p, i) => ({ preset: p, origIdx: i }))
    .filter(({ preset }) => (preset.mode || 'whoosh') === currentMode);
  const builtIn = currentMode === 'impact' ? IMPACT_PRESETS : currentMode === 'braam' ? BRAAM_PRESETS : PRESETS;
  const builtInCount = builtIn.length;

  // Built-in presets
  builtIn.forEach((preset, idx) => {
    if (lowerFilter && !preset.name.toLowerCase().includes(lowerFilter)) return;
    if (tag && !preset.tags.includes(tag)) return;

    const div = document.createElement('div');
    div.className = 'preset-item' + (idx === currentPresetIndex ? ' active' : '');
    div.innerHTML = `
      <span class="preset-name">${preset.name}</span>
      <span class="preset-tags-inline">${preset.tags.map(t => `<span class="tag-pill">${t}</span>`).join('')}</span>
    `;
    div.onclick = () => loadPreset(idx);
    list.appendChild(div);
  });

  // Custom presets
  const filteredCustoms = customs.filter(({ preset }) => {
    if (lowerFilter && !preset.name.toLowerCase().includes(lowerFilter)) return false;
    if (tag && tag !== 'custom' && !(preset.tags || []).includes(tag)) return false;
    return true;
  });

  if (filteredCustoms.length > 0 || (!tag && !lowerFilter && customs.length > 0)) {
    if (filteredCustoms.length > 0) {
      const divider = document.createElement('div');
      divider.className = 'custom-divider';
      divider.textContent = '★ My Presets';
      list.appendChild(divider);
    }

    customs.forEach(({ preset, origIdx }, ci) => {
      if (lowerFilter && !preset.name.toLowerCase().includes(lowerFilter)) return;
      if (tag && tag !== 'custom' && !(preset.tags || []).includes(tag)) return;

      const globalIdx = builtInCount + ci;
      const div = document.createElement('div');
      div.className = 'preset-item custom' + (globalIdx === currentPresetIndex ? ' active' : '');
      div.innerHTML = `
        <div class="preset-left">
          <span class="preset-name">${preset.name}</span>
          <span class="preset-tags-inline">${(preset.tags || []).map(t => `<span class="tag-pill">${t}</span>`).join('')}</span>
        </div>
        <button class="preset-delete" title="Delete preset">✕</button>
      `;
      div.querySelector('.preset-left').onclick = () => loadPreset(globalIdx);
      div.querySelector('.preset-delete').onclick = (e) => { e.stopPropagation(); deleteCustomPreset(origIdx); };
      list.appendChild(div);
    });
  }
}

function buildTagBar() {
  const bar = $('tagBar');
  if (!bar) return;
  const all = getAllPresets();
  const allTags = [...new Set(all.flatMap(p => p.tags || []))].sort();
  bar.innerHTML = `<button class="tag-btn${!activeTag ? ' active' : ''}" data-tag="">All</button>` +
    allTags.map(t => `<button class="tag-btn${activeTag === t ? ' active' : ''}" data-tag="${t}">${t}</button>`).join('');

  bar.querySelectorAll('.tag-btn').forEach(btn => {
    btn.onclick = () => {
      activeTag = btn.dataset.tag || null;
      buildTagBar();
      buildPresetList($('presetSearch')?.value, activeTag);
    };
  });
}

function loadPreset(idx) {
  currentPresetIndex = idx;
  const all = getAllPresets();
  const preset = all[idx];
  if (!preset) return;
  if (currentMode === 'impact') {
    const params = deepMerge(IMPACT_DEFAULT_PARAMS, preset.params);
    setImpactUIFromParams(params);
  } else if (currentMode === 'braam') {
    const params = deepMerge(BRAAM_DEFAULT_PARAMS, preset.params);
    setBraamUIFromParams(params);
  } else {
    const params = deepMerge(DEFAULT_PARAMS, preset.params);
    setUIFromParams(params);
  }
  buildPresetList($('presetSearch')?.value, activeTag);
  showStatus(`Loaded: ${preset.name}`);
  clearWaveform();
}

// ---- Preset JSON import/export ----

function exportPresetJSON() {
  const params = getCurrentParams();
  const json = JSON.stringify(params, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const prefix = currentMode === 'impact' ? 'impactlab' : currentMode === 'braam' ? 'braamlab' : 'whooshlab';
  downloadBlob(blob, `${prefix}_preset.json`);
  showStatus('Preset JSON exported');
}

function importPresetJSON() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.onchange = async () => {
    try {
      const text = await input.files[0].text();
      const parsed = JSON.parse(text);
      if (currentMode === 'impact') {
        const params = deepMerge(IMPACT_DEFAULT_PARAMS, parsed);
        setImpactUIFromParams(params);
      } else if (currentMode === 'braam') {
        const params = deepMerge(BRAAM_DEFAULT_PARAMS, parsed);
        setBraamUIFromParams(params);
      } else {
        const params = deepMerge(DEFAULT_PARAMS, parsed);
        setUIFromParams(params);
      }
      showStatus('Preset imported');
      clearWaveform();
    } catch (e) {
      showStatus('Invalid preset file');
    }
  };
  input.click();
}

// ---- Bind all value displays ----

function bindSliderDisplay(sliderId, displayId, formatter) {
  const slider = $(sliderId);
  const display = $(displayId);
  if (!slider || !display) return;
  slider.addEventListener('input', () => {
    display.textContent = formatter(slider.value);
  });
}

function initUI() {
  // Value displays — Whoosh
  bindSliderDisplay('duration', 'durationVal', v => parseFloat(v).toFixed(1) + 's');
  bindSliderDisplay('noiseGain', 'noiseGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('noiseAttack', 'noiseAttackVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('noiseHold', 'noiseHoldVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('noiseDecay', 'noiseDecayVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('noiseFilterFreqStart', 'noiseFilterFreqStartVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('noiseFilterFreqEnd', 'noiseFilterFreqEndVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('noiseFilterQ', 'noiseFilterQVal', v => parseFloat(v).toFixed(1));

  bindSliderDisplay('tonalGain', 'tonalGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('tonalPitchStart', 'tonalPitchStartVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('tonalPitchEnd', 'tonalPitchEndVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('tonalAttack', 'tonalAttackVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('tonalHold', 'tonalHoldVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('tonalDecay', 'tonalDecayVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('tonalFilterFreq', 'tonalFilterFreqVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('tonalFilterQ', 'tonalFilterQVal', v => parseFloat(v).toFixed(1));

  bindSliderDisplay('stereoWidth', 'stereoWidthVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('stereoPanStart', 'stereoPanStartVal', v => formatPan(parseFloat(v)));
  bindSliderDisplay('stereoPanEnd', 'stereoPanEndVal', v => formatPan(parseFloat(v)));

  bindSliderDisplay('reverbMix', 'reverbMixVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('masterGain', 'masterGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('masterCeiling', 'masterCeilingVal', v => parseFloat(v).toFixed(1) + ' dB');

  // Value displays — Impact
  bindSliderDisplay('impDuration', 'impDurationVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('impTransientGain', 'impTransientGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('impTransientAttack', 'impTransientAttackVal', v => (parseFloat(v) * 1000).toFixed(1) + 'ms');
  bindSliderDisplay('impTransientDecay', 'impTransientDecayVal', v => (parseFloat(v) * 1000).toFixed(0) + 'ms');
  bindSliderDisplay('impTransientFreq', 'impTransientFreqVal', v => formatFreq(sliderToFreq(v)));

  bindSliderDisplay('impNoiseGain', 'impNoiseGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('impNoiseAttack', 'impNoiseAttackVal', v => (parseFloat(v) * 1000).toFixed(1) + 'ms');
  bindSliderDisplay('impNoiseDecay', 'impNoiseDecayVal', v => (parseFloat(v) * 1000).toFixed(0) + 'ms');
  bindSliderDisplay('impNoiseFilterFreq', 'impNoiseFilterFreqVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('impNoiseFilterQ', 'impNoiseFilterQVal', v => parseFloat(v).toFixed(1));

  bindSliderDisplay('impBodyGain', 'impBodyGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('impBodyPitch', 'impBodyPitchVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('impBodyPitchEnd', 'impBodyPitchEndVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('impBodyAttack', 'impBodyAttackVal', v => (parseFloat(v) * 1000).toFixed(1) + 'ms');
  bindSliderDisplay('impBodyDecay', 'impBodyDecayVal', v => (parseFloat(v) * 1000).toFixed(0) + 'ms');
  bindSliderDisplay('impBodyFilterFreq', 'impBodyFilterFreqVal', v => formatFreq(sliderToFreq(v)));

  bindSliderDisplay('impSubGain', 'impSubGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('impSubPitch', 'impSubPitchVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('impSubPitchEnd', 'impSubPitchEndVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('impSubAttack', 'impSubAttackVal', v => (parseFloat(v) * 1000).toFixed(1) + 'ms');
  bindSliderDisplay('impSubDecay', 'impSubDecayVal', v => (parseFloat(v) * 1000).toFixed(0) + 'ms');

  bindSliderDisplay('impDistortionAmount', 'impDistortionAmountVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('impDistortionTone', 'impDistortionToneVal', v => formatFreq(sliderToFreq(v)));

  bindSliderDisplay('impFilterFreqStart', 'impFilterFreqStartVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('impFilterFreqEnd', 'impFilterFreqEndVal', v => formatFreq(sliderToFreq(v)));
  bindSliderDisplay('impFilterQ', 'impFilterQVal', v => parseFloat(v).toFixed(1));

  bindSliderDisplay('impReverbMix', 'impReverbMixVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('impMasterGain', 'impMasterGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('impMasterCeiling', 'impMasterCeilingVal', v => parseFloat(v).toFixed(1) + ' dB');

  // Value displays — Braam
  bindSliderDisplay('brmDuration', 'brmDurationVal', v => parseFloat(v).toFixed(1) + 's');
  bindSliderDisplay('brmOscVoices', 'brmOscVoicesVal', v => v);
  bindSliderDisplay('brmOscDetune', 'brmOscDetuneVal', v => Math.round(v) + '¢');
  bindSliderDisplay('brmOscGain', 'brmOscGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('brmOscAttack', 'brmOscAttackVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('brmOscRelease', 'brmOscReleaseVal', v => parseFloat(v).toFixed(2) + 's');

  bindSliderDisplay('brmPitchStart', 'brmPitchStartVal', v => Math.round(v) + ' Hz');
  bindSliderDisplay('brmPitchEnd', 'brmPitchEndVal', v => Math.round(v) + ' Hz');

  bindSliderDisplay('brmNoiseGain', 'brmNoiseGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('brmNoiseAttack', 'brmNoiseAttackVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('brmNoiseRelease', 'brmNoiseReleaseVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('brmNoiseFilterFreq', 'brmNoiseFilterFreqVal', v => Math.round(v) + ' Hz');
  bindSliderDisplay('brmNoiseFilterQ', 'brmNoiseFilterQVal', v => parseFloat(v).toFixed(1));

  bindSliderDisplay('brmSubGain', 'brmSubGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('brmSubPitch', 'brmSubPitchVal', v => Math.round(v) + ' Hz');
  bindSliderDisplay('brmSubAttack', 'brmSubAttackVal', v => parseFloat(v).toFixed(2) + 's');
  bindSliderDisplay('brmSubRelease', 'brmSubReleaseVal', v => parseFloat(v).toFixed(2) + 's');

  bindSliderDisplay('brmFilterFreqStart', 'brmFilterFreqStartVal', v => Math.round(v) + ' Hz');
  bindSliderDisplay('brmFilterFreqEnd', 'brmFilterFreqEndVal', v => Math.round(v) + ' Hz');
  bindSliderDisplay('brmFilterQ', 'brmFilterQVal', v => parseFloat(v).toFixed(1));

  bindSliderDisplay('brmDistortionAmount', 'brmDistortionAmountVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('brmDistortionTone', 'brmDistortionToneVal', v => Math.round(v) + ' Hz');

  bindSliderDisplay('brmStereoWidth', 'brmStereoWidthVal', v => Math.round(v * 100) + '%');

  bindSliderDisplay('brmReverbMix', 'brmReverbMixVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('brmMasterGain', 'brmMasterGainVal', v => Math.round(v * 100) + '%');
  bindSliderDisplay('brmMasterCeiling', 'brmMasterCeilingVal', v => parseFloat(v).toFixed(1) + ' dB');

  // Toggles — Whoosh
  $('noiseEnabled').addEventListener('change', e => toggleSection('noiseSection', e.target.checked));
  $('tonalEnabled').addEventListener('change', e => toggleSection('tonalSection', e.target.checked));
  $('reverbEnabled').addEventListener('change', e => toggleSection('reverbSection', e.target.checked));

  // Toggles — Impact
  $('impTransientEnabled').addEventListener('change', e => toggleSection('impTransientSection', e.target.checked));
  $('impNoiseEnabled').addEventListener('change', e => toggleSection('impNoiseSection', e.target.checked));
  $('impBodyEnabled').addEventListener('change', e => toggleSection('impBodySection', e.target.checked));
  $('impSubEnabled').addEventListener('change', e => toggleSection('impSubSection', e.target.checked));
  $('impDistortionEnabled').addEventListener('change', e => toggleSection('impDistortionSection', e.target.checked));
  $('impFilterEnabled').addEventListener('change', e => toggleSection('impFilterSection', e.target.checked));
  $('impReverbEnabled').addEventListener('change', e => toggleSection('impReverbSection', e.target.checked));

  // Toggles — Braam
  $('brmOscEnabled').addEventListener('change', e => toggleSection('brmOscSection', e.target.checked));
  $('brmPitchEnabled').addEventListener('change', e => toggleSection('brmPitchSection', e.target.checked));
  $('brmNoiseEnabled').addEventListener('change', e => toggleSection('brmNoiseSection', e.target.checked));
  $('brmSubEnabled').addEventListener('change', e => toggleSection('brmSubSection', e.target.checked));
  $('brmFilterEnabled').addEventListener('change', e => toggleSection('brmFilterSection', e.target.checked));
  $('brmDistortionEnabled').addEventListener('change', e => toggleSection('brmDistortionSection', e.target.checked));
  $('brmReverbEnabled').addEventListener('change', e => toggleSection('brmReverbSection', e.target.checked));

  // Transport
  $('playBtn').addEventListener('click', () => play(getCurrentParams()));
  $('stopBtn').addEventListener('click', stop);

  // Export
  $('exportBtn').addEventListener('click', () => {
    const params = getCurrentParams();
    const sr = parseInt($('exportSampleRate').value);
    const bd = parseInt($('exportBitDepth').value);
    exportWAV(params, sr, bd);
  });

  $('batchExportBtn').addEventListener('click', () => {
    const params = getCurrentParams();
    const sr = parseInt($('exportSampleRate').value);
    const bd = parseInt($('exportBitDepth').value);
    const count = parseInt($('batchCount').value) || 5;
    batchExport(params, count, sr, bd);
  });

  // Duration nudge buttons — Whoosh
  $('durationDown').addEventListener('click', () => {
    const el = $('duration');
    const cur = parseFloat(el.value);
    const step = cur <= 0.5 ? 0.1 : cur <= 2 ? 0.1 : 0.5;
    el.value = Math.max(0.1, +(cur - step).toFixed(1));
    el.dispatchEvent(new Event('input'));
  });
  $('durationUp').addEventListener('click', () => {
    const el = $('duration');
    const cur = parseFloat(el.value);
    const step = cur < 0.5 ? 0.1 : cur < 2 ? 0.1 : 0.5;
    el.value = Math.min(10, +(cur + step).toFixed(1));
    el.dispatchEvent(new Event('input'));
  });

  // Duration nudge buttons — Impact
  $('impDurationDown').addEventListener('click', () => {
    const el = $('impDuration');
    const cur = parseFloat(el.value);
    const step = cur <= 0.1 ? 0.01 : cur <= 0.5 ? 0.05 : 0.1;
    el.value = Math.max(0.01, +(cur - step).toFixed(2));
    el.dispatchEvent(new Event('input'));
  });
  $('impDurationUp').addEventListener('click', () => {
    const el = $('impDuration');
    const cur = parseFloat(el.value);
    const step = cur < 0.1 ? 0.01 : cur < 0.5 ? 0.05 : 0.1;
    el.value = Math.min(3, +(cur + step).toFixed(2));
    el.dispatchEvent(new Event('input'));
  });

  // Seed randomize — Whoosh
  $('randomizeSeed').addEventListener('click', () => {
    $('seed').value = Math.floor(Math.random() * 99999) + 1;
  });

  // Seed randomize — Impact
  $('impRandomizeSeed').addEventListener('click', () => {
    $('impSeed').value = Math.floor(Math.random() * 99999) + 1;
  });

  // Duration nudge buttons — Braam
  $('brmDurationDown').addEventListener('click', () => {
    const el = $('brmDuration');
    const cur = parseFloat(el.value);
    const step = cur <= 1 ? 0.1 : cur <= 3 ? 0.5 : 1.0;
    el.value = Math.max(0.5, +(cur - step).toFixed(1));
    el.dispatchEvent(new Event('input'));
  });
  $('brmDurationUp').addEventListener('click', () => {
    const el = $('brmDuration');
    const cur = parseFloat(el.value);
    const step = cur < 1 ? 0.1 : cur < 3 ? 0.5 : 1.0;
    el.value = Math.min(15, +(cur + step).toFixed(1));
    el.dispatchEvent(new Event('input'));
  });

  // Seed randomize — Braam
  $('brmRandomizeSeed').addEventListener('click', () => {
    $('brmSeed').value = Math.floor(Math.random() * 99999) + 1;
  });

  // Randomize All — Whoosh
  $('randomizeAllBtn').addEventListener('click', () => {
    const params = generateRandomParams();
    setUIFromParams(params);
    clearWaveform();
    showStatus('Random whoosh generated!');
    play(params);
  });

  // Randomize All — Impact
  $('impRandomizeAllBtn').addEventListener('click', () => {
    const params = generateRandomImpactParams();
    setImpactUIFromParams(params);
    clearWaveform();
    showStatus('Random impact generated!');
    play(params);
  });

  // Randomize All — Braam
  $('brmRandomizeAllBtn').addEventListener('click', () => {
    const params = generateRandomBraamParams();
    setBraamUIFromParams(params);
    clearWaveform();
    showStatus('Random braam generated!');
    play(params);
  });

  // Mode toggle
  $('modeWhoosh').addEventListener('click', () => switchMode('whoosh'));
  $('modeImpact').addEventListener('click', () => switchMode('impact'));
  $('modeBraam').addEventListener('click', () => switchMode('braam'));

  // Preset search
  $('presetSearch').addEventListener('input', e => {
    buildPresetList(e.target.value, activeTag);
  });

  // Save / Import / Export preset
  $('savePresetBtn').addEventListener('click', saveCurrentAsPreset);
  $('importPresetBtn').addEventListener('click', importPresetJSON);
  $('exportPresetBtn').addEventListener('click', exportPresetJSON);

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
    if (e.code === 'Space') { e.preventDefault(); isPlaying ? stop() : play(getCurrentParams()); }
    if (e.code === 'KeyE' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const params = getCurrentParams();
      const sr = parseInt($('exportSampleRate').value);
      const bd = parseInt($('exportBitDepth').value);
      exportWAV(params, sr, bd);
    }
  });

  // Canvas resize
  function resizeCanvas() {
    const canvas = $('waveformCanvas');
    const container = canvas.parentElement;
    canvas.width = container.clientWidth;
    canvas.height = container.clientHeight;
    clearWaveform();
  }
  window.addEventListener('resize', resizeCanvas);
  resizeCanvas();

  // Initialize impact section opacity states
  toggleSection('impSubSection', false);
  toggleSection('impDistortionSection', false);
  toggleSection('impFilterSection', false);
  toggleSection('impReverbSection', false);

  // Initialize braam section opacity states
  toggleSection('brmDistortionSection', false);

  // Build presets
  buildTagBar();
  buildPresetList('', null);
  loadPreset(0);
}

// ===================== INIT =====================

document.addEventListener('DOMContentLoaded', initUI);
