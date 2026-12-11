import { spawn } from "node:child_process";

/** Mono float32 PCM at the model's rate. */
export type Pcm = { samples: Float32Array; sampleRate: number };

export class UnsupportedAudioError extends Error {}

/** One upload decodes to at most this much audio; a dictation take or voice note is far shorter. */
export const MAX_AUDIO_SECONDS = 600;

/** PCM16 or float32 WAV, any rate and channel count, downmixed to mono. */
export function decodeWav(bytes: Uint8Array): Pcm | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    return null;
  }
  let format = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    // Streaming writers leave the data size as 0 or 0xFFFFFFFF; read to the end then.
    const declared = view.getUint32(offset + 4, true);
    const body = offset + 8;
    const size =
      id === "data" && (declared === 0 || body + declared > bytes.length)
        ? bytes.length - body
        : declared;
    if (id === "fmt ") {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
      // WAVE_FORMAT_EXTENSIBLE carries the real format in its sub-format GUID.
      if (format === 0xfffe && size >= 26) {
        format = view.getUint16(body + 24, true);
      }
    } else if (id === "data") {
      if (channels < 1 || channels > 8 || sampleRate < 8_000 || sampleRate > 192_000) {
        throw new UnsupportedAudioError(
          `WAV with ${channels} channels at ${sampleRate} Hz is not supported`,
        );
      }
      const pcm16 = format === 1 && bits === 16;
      const float32 = format === 3 && bits === 32;
      if (!pcm16 && !float32) {
        throw new UnsupportedAudioError(`WAV format ${format}/${bits}-bit is not supported`);
      }
      const frameBytes = (bits / 8) * channels;
      const frames = Math.floor(size / frameBytes);
      if (frames / sampleRate > MAX_AUDIO_SECONDS) {
        throw new UnsupportedAudioError(`Audio is longer than ${MAX_AUDIO_SECONDS / 60} minutes`);
      }
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) {
          const at = body + i * frameBytes + c * (bits / 8);
          sum += pcm16 ? view.getInt16(at, true) / 32768 : view.getFloat32(at, true);
        }
        samples[i] = sum / channels;
      }
      return { samples, sampleRate };
    }
    offset = body + size + (size % 2);
  }
  return null;
}

/** Linear-interpolation resample; enough for speech going into an ASR front end. */
export function resample(pcm: Pcm, rate: number): Pcm {
  if (pcm.sampleRate === rate || pcm.samples.length === 0) {
    return { samples: pcm.samples, sampleRate: rate };
  }
  const ratio = pcm.sampleRate / rate;
  const out = new Float32Array(Math.floor(pcm.samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(left + 1, pcm.samples.length - 1);
    const frac = pos - left;
    out[i] = pcm.samples[left]! * (1 - frac) + pcm.samples[right]! * frac;
  }
  return { samples: out, sampleRate: rate };
}

/** Any other container (ogg, webm, mp3, m4a) goes through ffmpeg when it is installed. */
export function decodeWithFfmpeg(bytes: Uint8Array, rate: number, bin = "ffmpeg"): Promise<Pcm> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      bin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        "pipe:0",
        "-t",
        String(MAX_AUDIO_SECONDS),
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        String(rate),
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", (err: NodeJS.ErrnoException) =>
      reject(
        err.code === "ENOENT"
          ? new UnsupportedAudioError("Only WAV is supported unless ffmpeg is installed")
          : err,
      ),
    );
    child.on("close", (code) => {
      if (code !== 0) {
        reject(
          new UnsupportedAudioError(
            `ffmpeg could not decode the audio: ${stderr.trim().slice(0, 200)}`,
          ),
        );
        return;
      }
      const all = Buffer.concat(chunks);
      const samples = new Float32Array(
        all.buffer,
        all.byteOffset,
        Math.floor(all.length / 4),
      ).slice();
      resolve({ samples, sampleRate: rate });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}

export async function decodeAudio(bytes: Uint8Array, rate: number): Promise<Pcm> {
  const wav = decodeWav(bytes);
  return wav ? resample(wav, rate) : decodeWithFfmpeg(bytes, rate);
}
