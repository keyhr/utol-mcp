import * as mupdf from "mupdf";

const MAX_PAGES = 50;
const IMAGE_DPI = 150;

export function openPdf(buffer: Buffer) {
  const doc = mupdf.Document.openDocument(buffer, "application/pdf");
  const totalPages = doc.countPages();
  return { doc, totalPages, pages: Math.min(totalPages, MAX_PAGES) };
}

export function extractText(doc: mupdf.Document, pages: number): string {
  const parts: string[] = [];
  for (let i = 0; i < pages; i++) {
    const page = doc.loadPage(i);
    parts.push(page.toStructuredText().asText());
  }
  return parts.join("\n\n");
}

export function renderPages(doc: mupdf.Document, pages: number): { data: string; mimeType: string }[] {
  const scale = IMAGE_DPI / 72;
  const images: { data: string; mimeType: string }[] = [];
  for (let i = 0; i < pages; i++) {
    const page = doc.loadPage(i);
    const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
    const png = pixmap.asPNG();
    images.push({ data: Buffer.from(png).toString("base64"), mimeType: "image/png" });
  }
  return images;
}
