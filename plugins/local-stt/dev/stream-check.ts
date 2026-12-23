// Manual check of live streaming against a running wednesdayai-stt (not shipped).
// TOKEN=$(cat ~/.openclaw/stt/token) node dev/stream-check.ts take.wav  (16 kHz mono PCM16 WAV)
// Add a second WAV, one person reading for 20 s, to see which lines are theirs.
// Plays the take in real time in Voice (vad) mode, then Dictate (manual) mode, logging events.
import { readFileSync } from "node:fs";
import { createLocalRealtimeProvider } from "../src/realtime-provider.ts";

const pcm = readFileSync(process.argv[2] ?? "").subarray(44);
const reading = process.argv[3];
const provider = createLocalRealtimeProvider();
const voices = reading
  ? [
      {
        id: "reader",
        ...(await provider.enrolVoice({
          providerConfig: { apiKey: process.env.TOKEN },
          audio: { buffer: readFileSync(reading), fileName: "reading.wav", mime: "audio/wav" },
        })),
      },
    ]
  : undefined;
for (const mode of ["vad", "manual"] as const) {
  const t0 = Date.now();
  const log = (line: string) => console.log(`${mode} +${Date.now() - t0}ms ${line}`);
  let done!: () => void;
  const closed = new Promise<void>((resolve) => (done = resolve));
  const session = provider.createSession({
    ...(voices ? { voices } : {}),
    providerConfig: {
      apiKey: process.env.TOKEN,
      endOfTurnSilenceMs: 500,
      ...(mode === "vad" ? { commitStrategy: "vad" } : {}),
    },
    locale: "en-AU",
    onSpeechStart: () => log("speech_start"),
    onPartial: (r) => log(`partial: ${r.text}`),
    onTranscript: (r) => log(`transcript: ${r.text}`),
    onEndOfTurn: (r) => log(`END_OF_TURN: ${r.text} ${JSON.stringify(r.segments ?? "")}`),
    onError: (e) => log(`ERROR ${e.message}`),
    onClose: () => {
      log("closed");
      done();
    },
  });
  await session.connect();
  for (let i = 0; i < pcm.length; i += 3200) {
    session.sendAudio(pcm.subarray(i, i + 3200));
    await new Promise((r) => setTimeout(r, 100));
  }
  // A live mic keeps sending audio after speech; silence (not a gap) is what ends a Voice turn.
  // Closing Voice mid-utterance drops that utterance, like the ElevenLabs provider.
  for (let i = 0; i < 15; i++) {
    session.sendAudio(Buffer.alloc(3200));
    await new Promise((r) => setTimeout(r, 100));
  }
  session.close();
  await closed;
}
