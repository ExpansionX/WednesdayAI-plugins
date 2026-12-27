import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { PAGE_CHARS, preparePage } from "./quotes.ts";
import { retrying } from "./retry.ts";
import { StartRefusedError, type StartsClient, type TaskFile } from "./starts-client.ts";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_FILES = 20;
const PAGES_PER_READ = 20;
const MAX_PAGES = 400;
/** The text of all files together. A thousand full pages of print are about this long. */
const MAX_TEXT = 3_000_000;

export type PdfPage = { page: number; text: string };

/** Reads some pages of a PDF. `pageCount` counts every page in the file. */
export type ReadPdf = (
  buffer: Buffer,
  pageNumbers: number[],
) => Promise<{ pages: PdfPage[]; pageCount: number }>;

export type OpenedFile = {
  /** What the agent calls it: f1, f2, … */
  ref: string;
  fileId: string;
  name: string;
  pages: PdfPage[];
  readAt: string;
};

export type OpenedFiles = { files: OpenedFile[]; notRead: string[] };

const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);

/** File names come from people and go into prompts and reports: one short plain line. */
export function cleanName(name: string): string {
  return (
    name
      .replace(/[\p{Cc}<>]+/gu, " ")
      .trim()
      .slice(0, 120) || "file"
  );
}

async function readAllPages(buffer: Buffer, readPdf: ReadPdf, signal: AbortSignal) {
  const pages: PdfPage[] = [];
  let pageCount = 1;
  for (let from = 1; from <= Math.min(pageCount, MAX_PAGES); from += PAGES_PER_READ) {
    signal.throwIfAborted();
    const part = await readPdf(buffer, range(from, from + PAGES_PER_READ - 1));
    pageCount = part.pageCount;
    pages.push(...part.pages);
  }
  return { pages, pageCount };
}

/**
 * Opens the task's PDFs in memory; nothing is written to disk. A file that can't be read never stops
 * the run: it is named in `notRead`, so the report says so.
 */
export async function openFiles(params: {
  client: StartsClient;
  startId: string;
  runKey: string;
  files: TaskFile[];
  readPdf: ReadPdf;
  signal: AbortSignal;
  retryMs: number;
}): Promise<OpenedFiles> {
  const opened: OpenedFile[] = [];
  const notRead: string[] = [];
  let room = MAX_TEXT;
  for (const [index, file] of params.files.entries()) {
    const name = cleanName(file.name);
    const skip = (why: string) => notRead.push(`${name}: ${why}`);
    if (index >= MAX_FILES) {
      skip(`only the first ${MAX_FILES} files are read`);
      continue;
    }
    if (file.type !== "application/pdf") {
      skip("I can only read PDFs for now");
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      skip("larger than 10 MB");
      continue;
    }
    params.signal.throwIfAborted();
    try {
      const buffer = await retrying(
        () =>
          params.client.file(params.startId, params.runKey, file.id, MAX_FILE_BYTES, params.signal),
        params.retryMs,
        params.signal,
      );
      const sha256 = createHash("sha256").update(buffer).digest("hex");
      if (buffer.length !== file.size || sha256 !== file.sha256) {
        skip("it didn't arrive whole");
        continue;
      }
      if (!buffer.subarray(0, 1024).includes("%PDF-")) {
        skip("it isn't really a PDF");
        continue;
      }
      const { pages, pageCount } = await readAllPages(buffer, params.readPdf, params.signal);
      if (!pages.some((page) => page.text.trim())) {
        skip("it has no readable text, so it may be a scan");
        continue;
      }
      if (pageCount > MAX_PAGES) {
        skip(`only the first ${MAX_PAGES} of ${pageCount} pages were read`);
      }
      const blank = pages.filter((page) => !page.text.trim()).length;
      if (blank > 0) {
        skip(`${blank} ${blank === 1 ? "page has" : "pages have"} no readable text`);
      }
      for (const page of pages) {
        if (page.text.length > PAGE_CHARS) {
          page.text = page.text.slice(0, PAGE_CHARS);
          skip(`page ${page.page} is very long, so only its first part was read`);
        }
      }
      let kept = 0;
      while (kept < pages.length && pages[kept].text.length <= room) {
        room -= pages[kept].text.length;
        // Here, page by page, so that checking quotes later never keeps the gateway waiting.
        preparePage(pages[kept]);
        await nextTurn();
        params.signal.throwIfAborted();
        kept += 1;
      }
      if (kept < pages.length) {
        room = 0;
        skip(
          kept > 0
            ? `the files are very long, so only the first ${kept} pages of this one were read`
            : "the files are very long, so this one was not read",
        );
        pages.length = kept;
        if (kept === 0) {
          continue;
        }
      }
      opened.push({
        ref: `f${opened.length + 1}`,
        fileId: file.id,
        name,
        pages,
        readAt: new Date().toISOString(),
      });
    } catch (error) {
      params.signal.throwIfAborted();
      if (error instanceof StartRefusedError) {
        // The same answer can mean that the file is gone or that the whole start is over.
        if (error.over && !(await params.client.check(params.startId, params.runKey))) {
          throw error;
        }
        skip("Shohin didn't give me this file");
        continue;
      }
      skip("it couldn't be opened, so it may be locked or damaged");
    }
  }
  return { files: opened, notRead };
}
