import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { registerSttCli } from "./src/cli.ts";
import { createLocalSttProvider } from "./src/provider.ts";

const plugin = {
  id: "local-stt",
  name: "Local speech-to-text",
  description:
    "Transcribes speech on your own hardware with NVIDIA Parakeet v3, in a separate wednesdayai-stt service.",
  register(api: OpenClawPluginApi) {
    api.registerMediaUnderstandingProvider(createLocalSttProvider());
    api.registerCli(({ program }) => registerSttCli(program, (line) => console.log(line)), {
      commands: ["stt"],
    });
  },
};

export default plugin;
