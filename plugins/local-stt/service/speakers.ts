import type { TimedWord } from "./engine.ts";
import { matchVoice, type KnownVoice, type VoiceMatch, type VoicePrint } from "./voiceprint.ts";

/** One person's words in a turn. */
export type VoiceSegment = { text: string } & VoiceMatch;

// The gap between two people talking to each other; most gaps inside a sentence are shorter.
const SPEAKER_GAP_SECONDS = 0.3;
// Sound kept on each side of a stretch, where a VAD clips soft edges.
const EDGE_SECONDS = 0.1;

type Stretch = { start: number; end: number };

/** Runs of speech, in seconds, that a speaker gap separates. */
function stretches(speech: readonly boolean[], frameSeconds: number): Stretch[] {
  const found: Stretch[] = [];
  speech.forEach((speaking, frame) => {
    if (!speaking) {
      return;
    }
    const start = frame * frameSeconds;
    const last = found.at(-1);
    if (last && start - last.end < SPEAKER_GAP_SECONDS) {
      last.end = start + frameSeconds;
    } else {
      found.push({ start, end: start + frameSeconds });
    }
  });
  return found;
}

function nearest(word: TimedWord, among: readonly Stretch[]): number {
  const at = (word.startMs + word.endMs) / 2000;
  const distances = among.map((s) => Math.max(s.start - at, at - s.end, 0));
  return distances.indexOf(Math.min(...distances));
}

/** Shares a decoded phrase's words out between the stretches of speech in it, and names each. */
export function splitByVoice(phrase: {
  text: string;
  words: readonly TimedWord[];
  samples: Float32Array;
  speech: readonly boolean[];
  frameSamples: number;
  sampleRate: number;
  voices: readonly KnownVoice[];
  /** Null when the voice model won't load: every line is then unsure. */
  print: VoicePrint | null;
}): VoiceSegment[] {
  const { text, words, samples, sampleRate, voices, print } = phrase;
  if (!text) {
    return [];
  }
  const found = stretches(phrase.speech, phrase.frameSamples / sampleRate);
  if (words.length === 0 || found.length === 0) {
    return [{ text, match: "unsure" }];
  }
  const said = found.map((): string[] => []);
  for (const word of words) {
    said[nearest(word, found)]?.push(word.text);
  }
  return found.flatMap(({ start, end }, i) => {
    const line = said[i]?.join(" ");
    if (!line) {
      return [];
    }
    const heard = samples.slice(
      Math.max(0, Math.round((start - EDGE_SECONDS) * sampleRate)),
      Math.round((end + EDGE_SECONDS) * sampleRate),
    );
    const match: VoiceMatch =
      print && voices.length > 0 ? matchVoice(print.embed(heard), voices) : { match: "unsure" };
    return [{ text: line, ...match }];
  });
}

/** One line per run of the same known voice. Others may be two people, so they stay apart. */
export function joinSameVoice(lines: readonly VoiceSegment[]): VoiceSegment[] {
  const joined: VoiceSegment[] = [];
  for (const line of lines) {
    const last = joined.at(-1);
    if (last?.match === "known" && line.match === "known" && last.voiceId === line.voiceId) {
      last.text += ` ${line.text}`;
    } else {
      joined.push({ ...line });
    }
  }
  return joined;
}
