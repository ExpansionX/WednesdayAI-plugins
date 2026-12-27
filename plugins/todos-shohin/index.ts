import type { OpenClawPluginApi } from "wednesdayai/plugin-sdk";
import { registerShohinCli } from "./src/cli.ts";
import { parseTodosShohinConfig } from "./src/config.ts";
import { createShohinTodoProvider } from "./src/provider.ts";
import { createShohinCall } from "./src/shohin-client.ts";
import { registerTaskRuns } from "./src/task-runs/index.ts";

const plugin = {
  id: "todos-shohin",
  name: "Tasks (Shohin)",
  version: "0.1.0",
  description:
    "Todos provider (ADR 2712) that keeps WednesdayAI Tasks in a Shohin organization through Shohin's MCP endpoint.",
  register(api: OpenClawPluginApi) {
    const config = parseTodosShohinConfig(api.pluginConfig);
    const call = createShohinCall({ baseUrl: config.baseUrl, timeoutMs: config.timeoutMs });
    api.registerTodoProvider(
      createShohinTodoProvider({ config, call, warn: (message) => api.logger.warn(message) }),
    );
    registerShohinCli(api, config);
    registerTaskRuns(api, config, call);
  },
};

export default plugin;
