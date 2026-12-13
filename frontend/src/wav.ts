// Pure-JS 16 kHz mono 16-bit PCM WAV encoder for universal cross-browser voice memos.
// WAV plays natively with exact duration & seeking on iOS Safari, macOS Safari, Chrome, Edge, Firefox,
// Android, and directly feeds speech-to-text tools without transcoding (~32 KB/s).

const TARGET_SAMPLE_RATE = 16000;

function downsampleTo16k(chunks: Float32Array[], inputRate: number): Float32Array {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  if (totalLen === 0) return new Float32Array(0);

  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  if (inputRate <= TARGET_SAMPLE_RATE || !Number.isFinite(inputRate)) {
    return merged;
  }

  const ratio = inputRate / TARGET_SAMPLE_RATE;
  const outLen = Math.max(1, Math.floor(totalLen / ratio));
  const out = new Float32Array(outLen);
  let pos = 0;
  for (let i = 0; i < outLen; i++) {
    const nextPos = Math.min(totalLen, Math.round((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = pos; j < nextPos; j++) {
      sum += merged[j];
      count++;
    }
    out[i] = count > 0 ? sum / count : merged[Math.min(pos, totalLen - 1)];
    pos = nextPos;
  }
  return out;
}

function writeAscii(view: DataView, offset: number, str: string) {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

export function encodeMonoWav16k(chunks: Float32Array[], inputSampleRate: number): Blob {
  const sampleRate = inputSampleRate <= TARGET_SAMPLE_RATE ? Math.round(inputSampleRate || TARGET_SAMPLE_RATE) : TARGET_SAMPLE_RATE;
  const samples = downsampleTo16k(chunks, inputSampleRate);
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([buf], { type: "audio/wav" });
}
