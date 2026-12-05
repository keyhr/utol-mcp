import { PDFDocument, loadImage } from "@napi-rs/canvas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect, it, vi } from "vitest";
import { UtolClient } from "../src/browser/client.js";
import { CacheStore } from "../src/cache/store.js";
import { createMcpServer } from "../src/mcp/server.js";

// 150 dpi で端数が出ないよう、ページ幅は 12pt 刻みにする。
const pageWidth = (pageNumber: number) => 72 + 12 * pageNumber;

function makePdf(pageCount: number): Buffer {
  const doc = new PDFDocument();
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
    // 文言と幅にページ番号を反映し、両モードで返ったページを識別する。
    const page = doc.beginPage(pageWidth(pageNumber), 24);
    page.fillText(`Page${pageNumber}`, 4, 16);
    doc.endPage();
  }
  return doc.close();
}

it.each([
  { mode: "text", totalPages: 50 },
  { mode: "text", totalPages: 51 },
  { mode: "image", totalPages: 50 },
  { mode: "image", totalPages: 51 },
])("get_material の $mode モードは全 $totalPages ページのうち 1〜50 ページを返す", async ({ mode, totalPages }) => {
  const idnumber = "course-id";
  const resourceId = "resource-id";
  const fileName = "material.pdf";
  const buffer = makePdf(totalPages);
  const cache = new CacheStore();
  vi.spyOn(cache, "get")
    .mockResolvedValueOnce([{ idnumber }])
    .mockResolvedValueOnce({ materials: [{ resourceId, fileName, objectName: "object-id", contentId: "content-id" }] });
  const utol = new UtolClient();
  vi.spyOn(utol, "downloadMaterial").mockResolvedValue({ buffer, bytes: buffer.length });

  const server = createMcpServer({ client: utol, cache, materialSink: { deliver: vi.fn() } });
  const client = new Client({ name: "get-material-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.request(
      { method: "tools/call", params: { name: "get_material", arguments: { idnumber, resourceId, mode } } },
      CallToolResultSchema,
    );
    expect(result.isError).toBeFalsy();
    const [header, ...pages] = result.content;
    if (header?.type !== "text") throw new Error("PDF のメタデータがありません。");
    expect(JSON.parse(header.text)).toMatchObject({
      fileName, bytes: buffer.length, mode, totalPages, pages: 50, pageRange: { start: 1, end: 50 },
    });
    const expectedPageNumbers = Array.from({ length: 50 }, (_, i) => i + 1);
    if (mode === "text") {
      expect(pages).toHaveLength(1);
      const body = pages[0];
      if (body?.type !== "text") throw new Error("PDF の本文がありません。");
      expect(body.text.trim().split(/\n+/)).toEqual(expectedPageNumbers.map((page) => `Page${page}`));
    } else {
      const widths = await Promise.all(pages.map(async (page) => {
        if (page.type !== "image" || page.mimeType !== "image/png") throw new Error("PNG 画像がありません。");
        return (await loadImage(Buffer.from(page.data, "base64"))).width;
      }));
      expect(widths).toEqual(expectedPageNumbers.map((page) => pageWidth(page) * 150 / 72));
    }
  } finally {
    await client.close();
    await server.close();
  }
});
