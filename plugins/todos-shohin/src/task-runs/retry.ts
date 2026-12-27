import { setTimeout as sleep } from "node:timers/promises";
import { StartRefusedError } from "./starts-client.ts";

/** Tries again after a lost connection. Every call Shohin offers can be sent twice safely. */
export async function retrying<T>(
  action: () => Promise<T>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      const final = error instanceof StartRefusedError && !error.retryable;
      if (final || attempt === 4 || signal?.aborted) {
        throw error;
      }
      await sleep(waitMs * 2 ** (attempt - 1));
    }
  }
}
