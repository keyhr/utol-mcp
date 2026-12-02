// unpdf 1.3 の型宣言は拡張子なしの相対パスを使うため、NodeNext で解決できる CommonJS 入口を使う。
import unpdf = require("unpdf");

const MAX_PAGES = 50;
const IMAGE_DPI = 150;
const canvasImport = () => import("@napi-rs/canvas");

async function openDocument(buffer: Buffer) {
  // 最初の読み込み時に PDF.js が仮の DOMMatrix を登録すると、後のグラデーション描画に失敗する。
  const CanvasFactory = await unpdf.createIsomorphicCanvasFactory(canvasImport);
  return unpdf.getDocumentProxy(new Uint8Array(buffer), {
    CanvasFactory,
    // Node.js では埋め込みフォントの字形をパスとして描画する。
    disableFontFace: true,
    verbosity: 0,
  });
}

export async function extractText(buffer: Buffer): Promise<string> {
  const pdf = await openDocument(buffer);
  try {
    const parts: string[] = [];
    // unpdf の一括抽出は全ページを読むため、先頭50ページだけを順に開く。
    for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
      const page = await pdf.getPage(n);
      const { items } = await page.getTextContent();
      const lines = items.map((item) => {
        if ("str" in item) return item.str + (item.hasEOL ? "\n" : "");
        return "";
      });
      parts.push(lines.join(""));
    }
    return parts.join("\n\n");
  } finally {
    await pdf.destroy();
  }
}

export async function renderPages(buffer: Buffer): Promise<{ data: string; mimeType: string }[]> {
  const pdf = await openDocument(buffer);
  try {
    const images = [];
    for (let n = 1; n <= Math.min(pdf.numPages, MAX_PAGES); n++) {
      const png = await unpdf.renderPageAsImage(pdf, n, {
        canvasImport,
        scale: IMAGE_DPI / 72,
        toDataURL: true,
      });
      images.push({ data: png.slice("data:image/png;base64,".length), mimeType: "image/png" });
      (await pdf.getPage(n)).cleanup();
    }
    return images;
  } finally {
    await pdf.destroy();
  }
}
