import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument, type PDFDocumentProxy } from "pdfjs-dist/legacy/build/pdf.mjs";

const MAX_PAGES = 50;
const IMAGE_DPI = 150;

// PDF.js は末尾が "/" のディレクトリにファイル名を連結して読む。
const pdfjsRoot = dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
const dataDir = (name: string) => join(pdfjsRoot, name) + "/";

export type PdfBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

/** 先頭50ページを本文1件またはページごとの PNG に変換し、総ページ数と変換したページ数を添えて返す。 */
export async function readPdf(buffer: Buffer, mode: "text" | "image") {
  const task = getDocument({
    data: new Uint8Array(buffer),
    // 非埋め込みフォントの CMap と標準フォント、JPEG 2000 などの画像の復号器を読む。
    cMapUrl: dataDir("cmaps"),
    standardFontDataUrl: dataDir("standard_fonts"),
    wasmUrl: dataDir("wasm"),
    // PDF 内の関数を eval で実行しない。
    isEvalSupported: false,
    verbosity: 0,
  });
  // 読み込みに失敗した場合も含め、読み込みタスクごと解放する。
  try {
    const pdf = await task.promise;
    const totalPages = pdf.numPages;
    const pages = Math.min(totalPages, MAX_PAGES);
    const blocks: PdfBlock[] = mode === "image"
      ? await renderPages(pdf, pages)
      : [{ type: "text", text: await extractText(pdf, pages) }];
    return { totalPages, pages, blocks };
  } finally {
    await task.destroy();
  }
}

async function extractText(pdf: PDFDocumentProxy, pages: number): Promise<string> {
  const parts: string[] = [];
  for (let n = 1; n <= pages; n++) {
    const page = await pdf.getPage(n);
    const { items } = await page.getTextContent();
    const lines = items.map((item) => {
      if ("str" in item) return item.str + (item.hasEOL ? "\n" : "");
      return "";
    });
    parts.push(lines.join(""));
  }
  return parts.join("\n\n");
}

async function renderPages(pdf: PDFDocumentProxy, pages: number): Promise<PdfBlock[]> {
  const images: PdfBlock[] = [];
  for (let n = 1; n <= pages; n++) {
    const page = await pdf.getPage(n);
    const { width, height } = page.getViewport({ scale: 1 });
    // 端数のある寸法は切り上げる。
    const canvas = createCanvas(Math.ceil((width * IMAGE_DPI) / 72), Math.ceil((height * IMAGE_DPI) / 72));
    await page.render({ canvas, viewport: page.getViewport({ scale: IMAGE_DPI / 72 }) }).promise;
    images.push({ type: "image", data: canvas.toBuffer("image/png").toString("base64"), mimeType: "image/png" });
    page.cleanup();
  }
  return images;
}
