import { readFile } from "node:fs/promises";
import { PDFDocument, createCanvas, loadImage } from "@napi-rs/canvas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { UtolClient } from "../src/browser/client.js";
import { CacheStore } from "../src/cache/store.js";
import { createMcpServer } from "../src/mcp/server.js";
import { LocalFileSink } from "../src/tools/material-sink.js";
import { readPdf, type PdfBlock } from "../src/util/pdf.js";

const fixture = (name: string) => readFile(new URL(`./fixtures/${name}`, import.meta.url));

async function pixels(block: PdfBlock | undefined) {
  if (block?.type !== "image") throw new Error("PNG 画像が必要");
  const image = await loadImage(Buffer.from(block.data, "base64"));
  const ctx = createCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  return ctx.getImageData(0, 0, image.width, image.height);
}

it("グラデーションと文字を150 dpiのPNGに描画する", async () => {
  const document = new PDFDocument();
  const page = document.beginPage(72, 36);
  const gradient = page.createLinearGradient(0, 0, 12, 0);
  gradient.addColorStop(0, "red");
  gradient.addColorStop(1, "blue");
  page.fillStyle = gradient;
  page.fillRect(0, 0, 12, 12);
  page.fillStyle = "black";
  page.fillText("Page1", 4, 26);
  document.endPage();
  const { blocks } = await readPdf(document.close(), "image");
  expect(blocks).toHaveLength(1);
  const [png] = blocks;
  if (png?.type !== "image") throw new Error("PNG 画像が必要");
  expect(png.mimeType).toBe("image/png");
  const bytes = Buffer.from(png.data, "base64");
  expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  const image = await loadImage(bytes);
  expect([image.width, image.height]).toEqual([150, 75]);
  const ctx = createCanvas(150, 75).getContext("2d");
  ctx.drawImage(image, 0, 0);
  const [red, green, blue] = ctx.getImageData(5, 5, 1, 1).data;
  expect(red).toBeGreaterThan(blue!);
  expect(green).toBe(0);
  // 図形だけ描画され、文字が消える退行を検出する。
  const textRegion = ctx.getImageData(0, 30, 150, 40);
  expect(textRegion.data.some((value, i) => i % 4 === 0 && value < 128)).toBe(true);
});

it("150 dpi で端数の出るページは寸法を切り上げる", async () => {
  const document = new PDFDocument();
  document.beginPage(73, 36);
  document.endPage();
  const { width, height } = await pixels((await readPdf(document.close(), "image")).blocks[0]);
  expect([width, height]).toEqual([153, 75]);
});

it("埋め込みのない日本語フォントの本文を抽出し、文字を描画する", async () => {
  const pdf = await fixture("japanese-cmap.pdf");
  expect((await readPdf(pdf, "text")).blocks).toEqual([
    { type: "text", text: expect.stringContaining("東京大学の講義資料") },
  ]);
  const { data } = await pixels((await readPdf(pdf, "image")).blocks[0]);
  expect(data.some((value, i) => i % 4 === 0 && value < 128)).toBe(true);
});

it("JPEG 2000 の画像を描画する", async () => {
  const { width, height, data } = await pixels((await readPdf(await fixture("jpx.pdf"), "image")).blocks[0]);
  const center = (height / 2 * width + width / 2) * 4;
  const [red, green, blue] = data.subarray(center, center + 3);
  expect(blue).toBeGreaterThan(150);
  expect(blue! - red!).toBeGreaterThan(100);
  expect(blue! - green!).toBeGreaterThan(50);
});

describe("get_material の PDF 応答", () => {
  const client = new UtolClient();
  const cache = new CacheStore();
  const mcp = new Client({ name: "pdf-test", version: "1.0.0" });
  const server = createMcpServer({ client, cache, materialSink: new LocalFileSink() });
  const idnumber = "2099_TEST_01";
  const material = { fileName: "slides.pdf", resourceId: "1", objectName: "slides", contentId: "2" };

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
  });

  afterAll(async () => {
    await mcp.close();
    await server.close();
    vi.restoreAllMocks();
  });

  async function call(buffer: Buffer, mode?: "image") {
    // UTOL から取得するデータだけを差し替え、登録済みツールから実際の PDF 処理を呼ぶ。
    vi.spyOn(cache, "get").mockResolvedValueOnce([{ idnumber }]).mockResolvedValueOnce({ materials: [material] });
    vi.spyOn(client, "downloadMaterial").mockResolvedValueOnce({ bytes: buffer.length, buffer });
    return CallToolResultSchema.parse(await mcp.callTool({
      name: "get_material",
      arguments: { idnumber, resourceId: material.resourceId, mode },
    }));
  }

  it("モード省略時は本文、画像指定時は各ページの PNG を資料情報に続けて返す", async () => {
    const document = new PDFDocument();
    for (const [label, color] of [["First", "red"], ["Second", "blue"]] as const) {
      const page = document.beginPage(72, 36);
      page.fillStyle = color;
      page.fillRect(0, 0, 12, 12);
      page.fillText(label, 4, 26);
      document.endPage();
    }
    const pdf = document.close();
    const meta = { fileName: material.fileName, bytes: pdf.length, totalPages: 2, pages: 2, pageRange: { start: 1, end: 2 } };
    function metadata(block: (typeof text.content)[number] | undefined) {
      if (block?.type !== "text") throw new Error("資料情報が必要");
      return JSON.parse(block.text);
    }
    const text = await call(pdf);
    expect(text.isError).toBeFalsy();
    expect(text.content).toHaveLength(2);
    expect(metadata(text.content[0])).toEqual({ ...meta, mode: "text" });
    expect(text.content[1]).toEqual({ type: "text", text: expect.stringMatching(/^\s*First\s+Second\s*$/) });

    const images = await call(pdf, "image");
    expect(images.isError).toBeFalsy();
    expect(images.content).toHaveLength(3);
    expect(metadata(images.content[0])).toEqual({ ...meta, mode: "image" });
    const colors = [];
    for (const block of images.content.slice(1)) {
      if (block.type !== "image") throw new Error("PNG 画像が必要");
      expect(block.mimeType).toBe("image/png");
      const image = await loadImage(Buffer.from(block.data, "base64"));
      const ctx = createCanvas(150, 75).getContext("2d");
      ctx.drawImage(image, 0, 0);
      colors.push([...ctx.getImageData(5, 5, 1, 1).data]);
    }
    expect(colors).toEqual([[255, 0, 0, 255], [0, 0, 255, 255]]);
  });

  it.each([undefined, "image"] as const)("破損 PDF はツールのエラー応答になる（mode=%s）", async (mode) => {
    const result = await call(Buffer.from("invalid PDF"), mode);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringMatching(/^エラー: .+/) }]);
  });
});
