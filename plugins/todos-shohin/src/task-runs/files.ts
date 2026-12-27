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

/** Reads until `room` characters are used, so that a huge file is never held whole. */
async function readPages(buffer: Buffer, readPdf: ReadPdf, room: number, signal: AbortSignal) {
  const pages: PdfPage[] = [];
  let pageCount = 1;
  let cut = 0;
  for (let from = 1; from <= Math.min(pageCount, MAX_PAGES); from += PAGES_PER_READ) {
    signal.throwIfAborted();
    const part = await readPdf(buffer, range(from, from + PAGES_PER_READ - 1));
    pageCount = part.pageCount;
    for (const { page, text } of part.pages) {
      const kept = { page, text: text.slice(0, PAGE_CHARS) };
      if (kept.text.length > room) {
        return { pages, pageCount, cut, full: true };
      }
      room -= kept.text.length;
      cut += kept.text.length < text.length ? 1 : 0;
      pages.push(kept);
      // Here, page by page, so that checking quotes later never keeps the gateway waiting.
      preparePage(kept);
      await nextTurn();
      signal.throwIfAborted();
    }
  }
  return { pages, pageCount, cut, full: false };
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
      const { pages, pageCount, cut, full } = await readPages(
        buffer,
        params.readPdf,
        room,
        params.signal,
      );
      room = full ? 0 : room - pages.reduce((sum, page) => sum + page.text.length, 0);
      if (full && pages.length === 0) {
        skip("the files are very long, so this one was not read");
        continue;
      }
      if (!full && !pages.some((page) => page.text.trim())) {
        skip("it has no readable text, so it may be a scan");
        continue;
      }
      if (full) {
        skip(
          `the files are very long, so only the first ${pages.length} pages of this one were read`,
        );
      } else if (pageCount > MAX_PAGES) {
        skip(`only the first ${MAX_PAGES} of ${pageCount} pages were read`);
      }
      const blank = pages.filter((page) => !page.text.trim()).length;
      if (blank > 0) {
        skip(`${blank} ${blank === 1 ? "page has" : "pages have"} no readable text`);
      }
      if (cut > 0) {
        skip(`${cut} very long ${cut === 1 ? "page was" : "pages were"} read only in part`);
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
