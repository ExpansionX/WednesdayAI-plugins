import type { Engine, Vad, VadStream } from "./engine.ts";
import { PauseSegmenter, type SegmentEvent } from "./segmenter.ts";

/**
 * Live transcription over one WebSocket. The client sends PCM16 mono 16 kHz as binary frames and
 * `{"type":"commit"}` to finish. The service answers with JSON:
 * - `speech_start`: the speaker started (VAD).
 * - `partial` `{text}`: the text so far in this turn (manual mode: the whole take).
 * - `transcript` `{text}` then `end_of_turn` `{text}`: a finished turn. In `vad` mode at each
 *   pause (Voice); in `manual` mode once, after `commit` (Dictate).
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
  private committed = false;
  private closed = false;
  private readonly socket: RealtimeSocket;
  private readonly engine: Engine;
  private readonly params: RealtimeParams;
  private readonly log: (line: string) => void;

  constructor(
    socket: RealtimeSocket,
    engine: Engine,
    vad: Vad,
    params: RealtimeParams,
    log: (line: string) => void,
  ) {
    this.socket = socket;
    this.engine = engine;
    this.params = params;
    this.log = log;
    this.vad = vad.open();
    this.segmenter = new PauseSegmenter({
      sampleRate: engine.sampleRate,
      frameSamples: vad.frameSamples,
      pauseMs: params.pauseMs,
    });
  }

  audio(data: Buffer): void {
    if (this.committed || this.closed) {
      return;
    }
    const samples = pcm16ToFloat(data);
    this.enqueue(async () => {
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
      const text =
        event.samples.length === 0
          ? ""
          : await this.engine.transcribe({
              samples: event.samples,
              ...(this.params.language ? { language: this.params.language } : {}),
              vocabulary: this.params.vocabulary,
            });
      if (text) {
        this.turn.push(text);
        this.send({ type: "partial", text: this.text() });
      }
      if (event.pause && this.params.mode === "vad" && this.turn.length > 0) {
        this.endTurn();
      }
    }
  }

  private endTurn(): void {
    const text = this.text();
    this.turn = [];
    this.send({ type: "transcript", text });
    this.send({ type: "end_of_turn", text });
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
