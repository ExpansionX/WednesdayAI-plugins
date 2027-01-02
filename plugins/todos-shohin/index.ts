import type { OpenClawPluginApi } from "wednesdayai/plugin-sdk";
import { registerShohinCli } from "./src/cli.ts";
import { parseTodosShohinConfig } from "./src/config.ts";
import { createGuidesTool, GUIDES_TOOL_NAME } from "./src/guides.ts";
import { createPlanningTool, PLANNING_TOOL_NAME } from "./src/planning.ts";
import { createShohinTodoProvider } from "./src/provider.ts";
import { createShohinCall } from "./src/shohin-client.ts";
import { createShowWorkTool, SHOW_WORK_TOOL_NAME } from "./src/show-work.ts";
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
    api.registerTool((ctx) => createShowWorkTool({ api, config, call, ctx }), {
      name: SHOW_WORK_TOOL_NAME,
    });
    for (const key of ["planningAgents", "guideAgents"] as const) {
      for (const id of config[key] ?? []) {
        if (!config.agents[id]) {
          api.logger.warn(`todos-shohin: ${key} names "${id}", which has no entry in agents`);
        }
      }
    }
    api.registerTool((ctx) => createPlanningTool({ api, config, call, ctx }), {
      name: PLANNING_TOOL_NAME,
    });
    api.registerTool((ctx) => createGuidesTool({ api, config, call, ctx }), {
      name: GUIDES_TOOL_NAME,
    });
  },
};

export default plugin;
