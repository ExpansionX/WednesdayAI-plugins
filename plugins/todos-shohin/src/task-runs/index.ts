import * as pluginSdk from "wednesdayai/plugin-sdk";
import type { OpenClawPluginApi } from "wednesdayai/plugin-sdk";
import type { TodosShohinConfig } from "../config.ts";
import type { ShohinCall } from "../shohin-client.ts";
import type { PdfPage, ReadPdf } from "./files.ts";
import { registerTaskRuns as register } from "./service.ts";
import { runToolsFor, TASK_TOOL_NAMES } from "./tools.ts";

type ExtractPdf = (params: {
  buffer: Buffer;
  pageNumbers: number[];
  maxPages: number;
  maxPixels: number;
  minTextChars: number;
}) => Promise<{ pages?: PdfPage[]; pageCount?: number }>;

const readPdf: ReadPdf = async (buffer, pageNumbers) => {
  // Older versions don't have it, and the rest of this plugin has to keep working there.
  const extract = (pluginSdk as { extractPdfContent?: ExtractPdf }).extractPdfContent;
  const content = await extract?.({
    buffer,
    pageNumbers,
    maxPages: pageNumbers.length,
    maxPixels: 1,
    // Never turn pages into pictures: only text is read.
    minTextChars: 0,
  });
  if (!content?.pages || !content.pageCount) {
    throw new Error("this WednesdayAI doesn't give page numbers");
  }
  return { pages: content.pages, pageCount: content.pageCount };
};

export function registerTaskRuns(
  api: OpenClawPluginApi,
  shohin: TodosShohinConfig,
  call: ShohinCall,
): void {
  api.registerTool((ctx) => runToolsFor(ctx.sessionKey), { names: [...TASK_TOOL_NAMES] });
  register(api, shohin, call, readPdf);
}
