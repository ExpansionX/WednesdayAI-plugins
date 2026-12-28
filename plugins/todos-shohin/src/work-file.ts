import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  normalizeAgentId,
  resolvePreferredOpenClawTmpDir,
  type OpenClawPluginToolContext,
} from "wednesdayai/plugin-sdk";
import { checkBaseUrl } from "./config.ts";

/** Shohin's own limit for a file on a task (its ADR-0039). */
export const MAX_WORK_FILE_BYTES = 10 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 60_000;

/** A refusal whose text is for the agent. It never quotes Shohin, an address or a key. */
export class WorkFileError extends Error {}

// Core before SDK contract 2.117 has no such check.
type FileContext = Pick<
  OpenClawPluginToolContext,
  "config" | "workspaceDir" | "workspaceLane" | "sandboxed"
> & { mayOpenFile?: (filePath: string) => Promise<boolean> };

/** The agent's `tools.fs.workspaceOnly`, which also limits what its read tool opens. */
function workspaceOnly(ctx: FileContext, agentId: string): boolean {
  // Config may spell an id in any case; the running agent's id is always normalized.
  const own = ctx.config?.agents?.list?.find(
    (agent) => normalizeAgentId(agent.id) === normalizeAgentId(agentId),
  );
  return (own?.tools?.fs?.workspaceOnly ?? ctx.config?.tools?.fs?.workspaceOnly) === true;
}

/** The folders an agent may send from: the same ones it may show files from in a chat. */
function allowedFolders(ctx: FileContext, agentId: string, stateDir: string): string[] {
  const lane = ctx.workspaceLane;
  // `workspaceDir` is the host folder, which a sandboxed run must not reach around its walls.
  if (!ctx.workspaceDir || ctx.sandboxed || lane?.policy.decision === "denied") {
    return [];
  }
  if (workspaceOnly(ctx, agentId)) {
    return [ctx.workspaceDir];
  }
  const shared = lane?.mode === "multi";
  return [
    ctx.workspaceDir,
    // Files people sent in chats live here. A shared agent needs core's check on whose they are.
    ...(shared && !ctx.mayOpenFile ? [] : [path.join(stateDir, "media")]),
    // The temp folder also holds the gateway's logs: not for one person among several.
    ...(shared ? [] : [resolvePreferredOpenClawTmpDir()]),
  ];
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** What Shohin takes, judged by the bytes. Checked here too, so nothing else leaves this machine. */
function isPdfOrPicture(data: Buffer): boolean {
  return (
    data.subarray(0, 1024).includes("%PDF-") ||
    data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
    data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
    (data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP")
  );
}

/** Reads a file the agent named, judged by where it really is after links are followed. */
export async function readWorkFile(params: {
  file: string;
  ctx: FileContext;
  agentId: string;
  stateDir: string;
}): Promise<{ data: Buffer; name: string }> {
  const { file, ctx } = params;
  const folders = allowedFolders(ctx, params.agentId, params.stateDir);
  if (!ctx.workspaceDir || folders.length === 0) {
    throw new WorkFileError("You can't send files from here. Add a link or a comment instead.");
  }
  const asked = path.resolve(ctx.workspaceDir, file);
  const real = await fs.realpath(asked).catch(() => undefined);
  const roots = await Promise.all(
    folders.map((folder) => fs.realpath(folder).catch(() => undefined)),
  );
  // One answer for "outside" and "missing", so the tool can't be used to look around the disk.
  if (
    !real ||
    !roots.some((root) => root !== undefined && isInside(root, real)) ||
    (ctx.mayOpenFile && !(await ctx.mayOpenFile(real)))
  ) {
    throw new WorkFileError("Can't read that file. Use a file in your workspace.");
  }
  // A folder on the way can be swapped for a link between the check and the open, so the open file
  // must still be the one at the checked path.
  const handle = await fs
    .open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch(() => {
      throw new WorkFileError("Can't read that file. Use a file in your workspace.");
    });
  try {
    const stat = await handle.stat();
    const [now, there] = await Promise.all([
      fs.realpath(real).catch(() => undefined),
      fs.lstat(real).catch(() => undefined),
    ]);
    if (now !== real || there?.ino !== stat.ino || there.dev !== stat.dev) {
      throw new WorkFileError("Can't read that file. Use a file in your workspace.");
    }
    if (!stat.isFile() || stat.size === 0) {
      throw new WorkFileError("That is empty or not a file.");
    }
    if (stat.size > MAX_WORK_FILE_BYTES) {
      throw new WorkFileError("That file is over 10 MB. Send a smaller one.");
    }
    // Only the size that was checked, also when something is still writing to the file.
    const data = Buffer.alloc(stat.size);
    let filled = 0;
    while (filled < data.length) {
      const { bytesRead } = await handle.read(data, filled, data.length - filled, filled);
      if (bytesRead === 0) {
        break;
      }
      filled += bytesRead;
    }
    const whole = data.subarray(0, filled);
    if (!isPdfOrPicture(whole)) {
      throw new WorkFileError("Only PDF, JPEG, PNG and WebP files can be added.");
    }
    return { data: whole, name: path.basename(asked) };
  } finally {
    await handle.close();
  }
}

const REFUSED: Record<number, string> = {
  400: "Shohin can't use that file. Send a PDF, JPEG, PNG or WebP file.",
  401: "The upload ran out of time. Try once more.",
  404: "Files can't be added to this task.",
  409: "This task already has as many files as it can hold. Add a link or a comment instead.",
  413: "That file is over 10 MB. Send a smaller one.",
};
const NOT_SURE =
  "The file may not have arrived. Try once more: the same file is never added twice.";

/**
 * Posts the file to the address `add_task_file` answered. The key in `headers` lets anyone who has
 * it add a file, so it goes nowhere else: errors are replaced, because fetch can quote a header.
 */
export async function uploadWorkFile(params: {
  offer: unknown;
  data: Buffer;
  fetchImpl?: typeof fetch;
  warn: (message: string) => void;
}): Promise<void> {
  let response: Response;
  try {
    const { url, headers } = params.offer as { url: string; headers: Record<string, string> };
    checkBaseUrl(url);
    response = await (params.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", ...headers },
      body: new Uint8Array(params.data),
      // A redirect would carry the key to another address.
      redirect: "error",
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
    await response.body?.cancel();
  } catch (error) {
    params.warn(
      `todos-shohin: a file upload failed (${error instanceof Error ? error.name : "error"})`,
    );
    throw new WorkFileError(NOT_SURE);
  }
  if (!response.ok) {
    params.warn(`todos-shohin: a file upload answered HTTP ${response.status}`);
    throw new WorkFileError(REFUSED[response.status] ?? NOT_SURE);
  }
}
