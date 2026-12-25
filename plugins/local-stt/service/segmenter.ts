// Cuts a live audio stream into phrases at pauses, from Silero VAD frame probabilities, so an
// offline model (Parakeet TDT) can decode each phrase as soon as the speaker pauses. A slimmer
// port of Orca's VadPauseSegmenter (src/main/speech/stt-vad-pause-segmenter.ts), with its tuning.

// Silero's own defaults: a frame at or above this is speech; inside speech, one below the second is silence.
const SPEECH_PROBABILITY = 0.5;
const SILENCE_PROBABILITY = 0.35;
// Silence kept ahead of detected speech so a soft first syllable isn't clipped.
const PREROLL_SECONDS = 0.4;
// A click or cough alone never makes a phrase.
const MIN_SPEECH_SECONDS = 0.25;
// Bound one decode; a phrase this long is cut even without a pause.
const MAX_PHRASE_SECONDS = 20;
// Words while the speaker is still talking: Voice waits well under a second for them before a
// paused reply carries on, so the first look comes early, and again at each short breath.
const FIRST_INTERIM_SPEECH_SECONDS = 0.4;
const INTERIM_SPEECH_SECONDS = 0.8;
const INTERIM_BREATH_SECONDS = 0.2;

export type SegmentEvent =
  | { kind: "speech-start" }
  /** The open phrase so far, with new speech in it since the last one. The phrase goes on. */
  | { kind: "interim"; samples: Float32Array }
  /**
   * `pause`: the speaker stopped (an end of turn). Otherwise the phrase hit the decode bound or input
   * ended. A pause right after a decode-bound cut ends the turn with no new audio: `samples` is empty.
   * `speech` says for each VAD frame of `samples` whether someone was speaking.
   */
  | { kind: "phrase"; samples: Float32Array; speech: boolean[]; pause: boolean };

export type SegmenterOptions = {
  sampleRate: number;
  frameSamples: number;
  /** Silence that ends a phrase. */
  pauseMs: number;
};

function concat(parts: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export class PauseSegmenter {
  private readonly pauseFrames: number;
  private readonly minSpeechFrames: number;
  private readonly prerollFrames: number;
  private readonly maxPhraseFrames: number;
  private readonly firstInterimFrames: number;
  private readonly nextInterimFrames: number;
  private readonly breathFrames: number;
  private unscored: Float32Array = new Float32Array(0);
  private preroll: Float32Array[] = [];
  private phrase: Float32Array[] = [];
  /** One entry per frame of `phrase`. */
  private speech: boolean[] = [];
  private inSpeech = false;
  private speechFrames = 0;
  private silentFrames = 0;
  /** `speechFrames` at the last interim. */
  private interimFrames = 0;

  private readonly opts: SegmenterOptions;

  constructor(opts: SegmenterOptions) {
    this.opts = opts;
    const frames = (seconds: number) => Math.ceil((seconds * opts.sampleRate) / opts.frameSamples);
    this.pauseFrames = frames(opts.pauseMs / 1000);
    this.minSpeechFrames = frames(MIN_SPEECH_SECONDS);
    this.prerollFrames = frames(PREROLL_SECONDS);
    this.maxPhraseFrames = frames(MAX_PHRASE_SECONDS);
    this.firstInterimFrames = frames(FIRST_INTERIM_SPEECH_SECONDS);
    this.nextInterimFrames = frames(INTERIM_SPEECH_SECONDS);
    this.breathFrames = frames(INTERIM_BREATH_SECONDS);
  }

  /** Audio fed to the VAD; scored later by `score`. */
  push(samples: Float32Array): void {
    this.unscored = concat([this.unscored, samples]);
  }

  /** Probabilities for the next frames of pushed audio, in order. */
  score(probs: readonly number[]): SegmentEvent[] {
    const events: SegmentEvent[] = [];
    const { frameSamples } = this.opts;
    let offset = 0;
    for (const p of probs) {
      const frame = this.unscored.slice(
        offset,
        Math.min(this.unscored.length, offset + frameSamples),
      );
      offset += frameSamples;
      if (!this.inSpeech) {
        if (p < SPEECH_PROBABILITY) {
          this.preroll.push(frame);
          if (this.preroll.length > this.prerollFrames) {
            this.preroll.shift();
          }
          continue;
        }
        this.inSpeech = true;
        this.speechFrames = 0;
        this.silentFrames = 0;
        this.phrase = this.preroll;
        this.speech = this.preroll.map(() => false);
        this.preroll = [];
      }
      this.phrase.push(frame);
      this.speech.push(p >= SPEECH_PROBABILITY);
      if (p >= SPEECH_PROBABILITY) {
        this.speechFrames += 1;
        if (this.speechFrames === this.minSpeechFrames) {
          events.push({ kind: "speech-start" });
        }
      }
      this.silentFrames = p < SILENCE_PROBABILITY ? this.silentFrames + 1 : 0;
      if (this.silentFrames >= this.pauseFrames) {
        events.push(...this.endPhrase(true));
      } else if (this.phrase.length >= this.maxPhraseFrames) {
        if (this.speechFrames >= this.minSpeechFrames) {
          // Still speaking: decode what there is and carry on in the same utterance.
          events.push({
            kind: "phrase",
            samples: concat(this.phrase),
            speech: this.speech,
            pause: false,
          });
          this.phrase = [];
          this.speech = [];
          this.interimFrames = this.speechFrames;
        } else {
          // 20 s of not-quite-speech (a hum near the threshold) is noise, not a phrase.
          this.reset();
        }
      } else if (this.interimDue()) {
        this.interimFrames = this.speechFrames;
        events.push({ kind: "interim", samples: concat(this.phrase) });
      }
    }
    this.unscored = this.unscored.slice(Math.min(offset, this.unscored.length));
    return events;
  }

  /** End of input: the open phrase, if it held real speech. */
  flush(): SegmentEvent[] {
    const events = this.inSpeech ? this.endPhrase(false) : [];
    this.preroll = [];
    this.unscored = new Float32Array(0);
    return events;
  }

  private interimDue(): boolean {
    const fresh = this.speechFrames - this.interimFrames;
    if (fresh === 0 || this.speechFrames < this.minSpeechFrames) {
      return false;
    }
    const enough = this.interimFrames === 0 ? this.firstInterimFrames : this.nextInterimFrames;
    return fresh >= enough || this.silentFrames === this.breathFrames;
  }

  private endPhrase(pause: boolean): SegmentEvent[] {
    const real = this.speechFrames >= this.minSpeechFrames;
    // Trailing pause frames carry no speech; keep a little of it as the model's end context.
    // After a decode-bound cut the phrase can be all pause, so nothing is left to decode.
    const held = pause ? this.phrase.length - this.pauseFrames : this.phrase.length;
    const frames = held > 0 ? held + (pause ? this.prerollFrames : 0) : 0;
    const samples = concat(this.phrase.slice(0, frames));
    const speech = this.speech.slice(0, frames);
    this.reset();
    if (!real || (!pause && samples.length === 0)) {
      return [];
    }
    return [{ kind: "phrase", samples, speech, pause }];
  }

  private reset(): void {
    this.phrase = [];
    this.speech = [];
    this.inSpeech = false;
    this.speechFrames = 0;
    this.silentFrames = 0;
    this.interimFrames = 0;
  }
}
