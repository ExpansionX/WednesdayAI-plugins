import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerSttCli } from "./src/cli.ts";
import { createLocalSttProvider } from "./src/provider.ts";
import { createLocalRealtimeProvider } from "./src/realtime-provider.ts";

const plugin = {
  id: "local-stt",
  name: "Local speech-to-text",
  description:
    "Transcribes speech on your own hardware with NVIDIA Parakeet v3, in a separate wednesdayai-stt service.",
  register(api: OpenClawPluginApi) {
    api.registerMediaUnderstandingProvider(createLocalSttProvider());
    // The npm `openclaw` dev types predate the fork's seam (onEndOfTurn); the shape matches core's.
    api.registerRealtimeTranscriptionProvider(createLocalRealtimeProvider() as never);
    api.registerCli(({ program }) => registerSttCli(program, (line) => console.log(line)), {
      commands: ["stt"],
    });
  },
};

export default plugin;
