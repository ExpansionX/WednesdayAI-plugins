import { join } from "node:path";
import { listAgentIds, type OpenClawPluginApi } from "wednesdayai/plugin-sdk";
import { setAgentToken } from "./agent-token.ts";
import {
  parseTodosShohinConfig,
  type ShohinPrincipalConfig,
  type TodosShohinConfig,
} from "./config.ts";

type RuntimeConfig = OpenClawPluginApi["runtime"]["config"];

async function saveAgent(
  runtimeConfig: RuntimeConfig,
  agentId: string,
  entry: ShohinPrincipalConfig,
): Promise<void> {
  const { snapshot, writeOptions } = await runtimeConfig.readConfigFileSnapshotForWrite();
  if (!snapshot.valid) {
    throw new Error("the config file is not valid");
  }
  // `resolved` has no runtime defaults, so none leak into the file.
  const next = structuredClone(snapshot.resolved);
  const plugin = next.plugins?.entries?.["todos-shohin"];
  if (!plugin?.config) {
    throw new Error("plugins.entries.todos-shohin.config is missing");
  }
  plugin.config.agents = {
    ...(plugin.config.agents as Record<string, unknown> | undefined),
    [agentId]: entry,
  };
  // The file may have changed since this command started; a duplicate would stop the plugin loading.
  parseTodosShohinConfig(plugin.config);
  await runtimeConfig.writeConfigFile(next, writeOptions);
}

export function registerShohinCli(api: OpenClawPluginApi, config: TodosShohinConfig): void {
  api.registerCli(
    ({ program }) => {
      program
        .command("shohin-token")
        .description("Make an agent's Shohin token and store it in .env, without showing it")
        .argument("<agent>", "Agent id the token is for")
        .requiredOption("--manager <agent>", "Agent id whose Shohin member manages AI members")
        .option("--member <name>", "Name or address of the AI member; needed for a new agent")
        .action(async (agentId: string, options: { manager: string; member?: string }) => {
          try {
            const result = await setAgentToken({
              agentId,
              managerId: options.manager,
              member: options.member,
              agentIds: listAgentIds(api.config),
              config,
              env: process.env,
              envPath: join(api.runtime.state.resolveStateDir(), ".env"),
              saveAgent: (id, entry) => saveAgent(api.runtime.config, id, entry),
            });
            const lines = [
              `${agentId} now acts as ${result.name} in Shohin. Its token is in ${result.tokenEnv}.`,
              "Restart the gateway to start using it.",
            ];
            if (result.olderTokenIds.length > 0) {
              lines.push(
                `Older tokens still work: ${result.olderTokenIds.join(", ")}. After the restart, revoke them with revoke_ai_member_token.`,
              );
            }
            process.stdout.write(`${lines.join("\n")}\n`);
          } catch (error) {
            program.error(error instanceof Error ? error.message : String(error));
          }
        });
    },
    { commands: ["shohin-token"] },
  );
}
