import type { Engine, TranscribeRequest, Vad, VadStream } from "./engine.ts";
import { PauseSegmenter, type SegmentEvent } from "./segmenter.ts";
import { joinSameVoice, splitByVoice, type VoiceSegment } from "./speakers.ts";
import type { KnownVoice, VoicePrint } from "./voiceprint.ts";

/**
 * Live transcription over one WebSocket. The client sends PCM16 mono 16 kHz as binary frames and
 * `{"type":"commit"}` to finish. `{"type":"voices","voices":[{id, model, embedding}]}`, sent before
 * any audio, asks who said what: `transcript` and `end_of_turn` then also carry `segments`, the
 * turn's lines in order, each `{text, match: "known"|"other"|"unsure", voiceId?}`. The service
 * keeps none of it past the connection. The service answers with JSON:
 * - `speech_start`: the speaker started (VAD).
 * - `partial` `{text}`: the text so far in this turn (manual mode: the whole take). In `vad` mode
 *   it also comes while the speaker is still talking, and its last words can still change.
 * - `transcript` `{text}` then `end_of_turn` `{text}`: a finished turn. In `vad` mode at each
 *   pause (Voice), with empty text when the speech held no words; in `manual` mode once, after `commit` (Dictate).
 * - `done`, after `commit` once everything is decoded; then the service closes the socket.
 * - `error` `{message}`.
 */
export type RealtimeMode = "vad" | "manual";

export type RealtimeParams = {
  mode: RealtimeMode;
  /** Silence that ends a turn (vad) or a phrase (manual). */
  pauseMs: number;
  language?: string;
  vocabulary: string[];
};

const MAX_VOICES = 20;
// Further behind than this, catching up matters more than words for an unfinished phrase.
const MAX_INTERIM_BACKLOG_SECONDS = 0.5;

/** The usable voices of a `voices` message; null when it is malformed. */
export function knownVoices(message: unknown): KnownVoice[] | null {
  const voices = (message as { voices?: unknown }).voices;
  if (!Array.isArray(voices) || voices.length > MAX_VOICES) {
    return null;
  }
  const valid = voices.every(
    (voice: Partial<KnownVoice> | null) =>
      typeof voice?.id === "string" &&
      typeof voice.model === "string" &&
      Array.isArray(voice.embedding) &&
      voice.embedding.length > 0 &&
      voice.embedding.every((value) => Number.isFinite(value)),
  );
  return valid ? (voices as KnownVoice[]) : null;
}

export type RealtimeSocket = {
  send(text: string): void;
  close(): void;
};

/** Reads the connection URL's query: `mode`, `silence_ms`, `language`, repeated `vocabulary`. */
export function realtimeParams(url: URL): RealtimeParams {
  const mode: RealtimeMode = url.searchParams.get("mode") === "vad" ? "vad" : "manual";
  const silence = Number(url.searchParams.get("silence_ms"));
  const language = url.searchParams.get("language")?.trim();
  return {
    mode,
    pauseMs:
      Number.isFinite(silence) && silence >= 200 && silence <= 5000
        ? silence
        : mode === "vad"
          ? 500
          : 600,
    ...(language ? { language } : {}),
    vocabulary: url.searchParams
      .getAll("vocabulary")
      .map((term) => term.trim())
      .filter(Boolean)
      .slice(0, 200),
  };
}

function pcm16ToFloat(data: Buffer): Float32Array {
  const samples = new Float32Array(Math.floor(data.length / 2));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = data.readInt16LE(i * 2) / 32768;
  }
  return samples;
}

export class RealtimeStream {
  private readonly segmenter: PauseSegmenter;
  private readonly vad: VadStream;
  /** Audio work (VAD, then decodes) runs strictly in arrival order. */
  private chain: Promise<void> = Promise.resolve();
  private turn: string[] = [];
  private segments: VoiceSegment[] = [];
  /** Set once the client asked who is speaking; `print` is null when the voice model won't load. */
  private speakers: { voices: KnownVoice[]; print: VoicePrint | null } | undefined;
  private heardAudio = false;
  private waitingSamples = 0;
  private committed = false;
  private closed = false;
  private readonly socket: RealtimeSocket;
  private readonly engine: Engine;
  private readonly params: RealtimeParams;
  private readonly log: (line: string) => void;
  private readonly loadPrint: () => Promise<VoicePrint>;
  private readonly frameSamples: number;

  constructor(
    socket: RealtimeSocket,
    engine: Engine,
    vad: Vad,
    params: RealtimeParams,
    log: (line: string) => void,
    loadPrint: () => Promise<VoicePrint>,
  ) {
    this.socket = socket;
    this.engine = engine;
    this.params = params;
    this.log = log;
    this.loadPrint = loadPrint;
    this.frameSamples = vad.frameSamples;
    this.vad = vad.open();
    this.segmenter = new PauseSegmenter({
      sampleRate: engine.sampleRate,
      frameSamples: vad.frameSamples,
      pauseMs: params.pauseMs,
    });
  }

  /** Say who spoke, for the rest of this stream. */
  recognise(message: unknown): void {
    if (this.committed || this.closed) {
      return;
    }
    const voices = knownVoices(message);
    if (!voices || this.heardAudio) {
      this.send({
        type: "error",
        message: voices ? "Send voices before any audio" : "Malformed voices message",
      });
      return;
    }
    const speakers: { voices: KnownVoice[]; print: VoicePrint | null } = {
      voices: [],
      print: null,
    };
    this.speakers = speakers;
    this.enqueue(async () => {
      try {
        const print = await this.loadPrint();
        speakers.print = print;
        speakers.voices = voices.filter(
          (voice) => voice.model === print.model && voice.embedding.length === print.dimension,
        );
        if (speakers.voices.length < voices.length) {
          this.log("some voices were saved with another voice model and need saving again");
        }
      } catch (err) {
        // The words matter more than whose they are: carry on, unsure of everyone.
        this.log(`voice model failed to load: ${String(err)}`);
      }
    });
  }

  audio(data: Buffer): void {
    if (this.committed || this.closed) {
      return;
    }
    this.heardAudio = true;
    const samples = pcm16ToFloat(data);
    this.waitingSamples += samples.length;
    this.enqueue(async () => {
      this.waitingSamples -= samples.length;
      this.segmenter.push(samples);
      const { probs } = await this.vad.streamFeed(samples);
      await this.handle(this.segmenter.score(probs));
    });
  }

  commit(): void {
    if (this.committed || this.closed) {
      return;
    }
    this.committed = true;
    this.enqueue(async () => {
      const { probs } = await this.vad.streamFlush();
      await this.handle([...this.segmenter.score(probs), ...this.segmenter.flush()]);
      if (this.turn.length > 0 || this.params.mode === "manual") {
        this.endTurn();
      }
      this.send({ type: "done" });
      this.socket.close();
    });
  }

  /** The socket went away: drop the rest. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.chain.finally(() => this.vad.dispose()).catch(() => {});
  }

  private enqueue(work: () => Promise<void>): void {
    this.chain = this.chain.then(async () => {
      if (this.closed) {
        return;
      }
      try {
        await work();
      } catch (err) {
        this.log(`realtime stream failed: ${String(err)}`);
        this.send({ type: "error", message: "Transcription failed" });
        this.socket.close();
        this.close();
      }
    });
  }

  private async handle(events: SegmentEvent[]): Promise<void> {
    for (const event of events) {
      if (event.kind === "speech-start") {
        this.send({ type: "speech_start" });
        continue;
      }
      if (event.kind === "interim") {
        await this.interim(event.samples);
        continue;
      }
      const text = event.samples.length === 0 ? "" : await this.decode(event.samples, event.speech);
      if (text) {
        this.turn.push(text);
        this.send({ type: "partial", text: this.text() });
      }
      if (event.pause && this.params.mode === "vad") {
        // Also with no words: `speech_start` went out, and Voice waits for the turn it opened.
        this.endTurn();
      }
    }
  }

  private async interim(samples: Float32Array): Promise<void> {
    if (
      this.params.mode !== "vad" ||
      this.committed ||
      this.waitingSamples > MAX_INTERIM_BACKLOG_SECONDS * this.engine.sampleRate
    ) {
      return;
    }
    const text = await this.engine.transcribe(this.request(samples));
    if (text) {
      this.send({ type: "partial", text: [...this.turn, text].join(" ") });
    }
  }

  private request(samples: Float32Array): TranscribeRequest {
    return {
      samples,
      ...(this.params.language ? { language: this.params.language } : {}),
      vocabulary: this.params.vocabulary,
    };
  }

  private endTurn(): void {
    const result = {
      text: this.text(),
      ...(this.speakers ? { segments: joinSameVoice(this.segments) } : {}),
    };
    this.turn = [];
    this.segments = [];
    this.send({ type: "transcript", ...result });
    this.send({ type: "end_of_turn", ...result });
  }

  private async decode(samples: Float32Array, speech: boolean[]): Promise<string> {
    const req = this.request(samples);
    if (!this.speakers) {
      return this.engine.transcribe(req);
    }
    // The phrase is decoded whole and shared out by word times. Decoding each person's stretch on
    // its own lost 15 of 96 short words that the whole phrase got right.
    const heard = await this.engine.transcribeWords(req);
    const { print, voices } = this.speakers;
    try {
      this.segments.push(
        ...splitByVoice({
          ...heard,
          samples,
          speech,
          frameSamples: this.frameSamples,
          sampleRate: this.engine.sampleRate,
          voices,
          print,
        }),
      );
    } catch (err) {
      this.log(`voice check failed: ${String(err)}`);
      this.segments.push({ text: heard.text, match: "unsure" });
    }
    return heard.text;
  }

  private text(): string {
    return this.turn.join(" ");
  }

  private send(message: Record<string, unknown>): void {
    if (!this.closed) {
      this.socket.send(JSON.stringify(message));
    }
  }
}
