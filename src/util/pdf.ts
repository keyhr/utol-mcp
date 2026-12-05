// unpdf 1.3 の型宣言は拡張子なしの相対パスを使うため、NodeNext で解決できる CommonJS 入口を使う。
import unpdf = require("unpdf");

const MAX_PAGES = 50;
const IMAGE_DPI = 150;
const canvasImport = () => import("@napi-rs/canvas");

type PdfDocument = Awaited<ReturnType<typeof unpdf.getDocumentProxy>>;

export type PdfBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

/** 先頭50ページを本文1件またはページごとの PNG に変換し、総ページ数と変換したページ数を添えて返す。 */
export async function readPdf(buffer: Buffer, mode: "text" | "image") {
  // 最初の読み込み時に PDF.js が仮の DOMMatrix を登録すると、後のグラデーション描画に失敗する。
  const CanvasFactory = await unpdf.createIsomorphicCanvasFactory(canvasImport);
  const pdf = await unpdf.getDocumentProxy(new Uint8Array(buffer), {
    CanvasFactory,
    // Node.js では埋め込みフォントの字形をパスとして描画する。
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const totalPages = pdf.numPages;
    const pages = Math.min(totalPages, MAX_PAGES);
    const blocks: PdfBlock[] = mode === "image"
      ? await renderPages(pdf, pages)
      : [{ type: "text", text: await extractText(pdf, pages) }];
    return { totalPages, pages, blocks };
  } finally {
    await pdf.destroy();
  }
}

async function extractText(pdf: PdfDocument, pages: number): Promise<string> {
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

async function renderPages(pdf: PdfDocument, pages: number): Promise<PdfBlock[]> {
  const images: PdfBlock[] = [];
  for (let n = 1; n <= pages; n++) {
    const png = await unpdf.renderPageAsImage(pdf, n, {
      canvasImport,
      scale: IMAGE_DPI / 72,
      toDataURL: true,
    });
    images.push({ type: "image", data: png.slice("data:image/png;base64,".length), mimeType: "image/png" });
    (await pdf.getPage(n)).cleanup();
  }
  return images;
}
