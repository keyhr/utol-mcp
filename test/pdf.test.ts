import { PDFDocument, createCanvas, loadImage } from "@napi-rs/canvas";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { UtolClient } from "../src/browser/client.js";
import { CacheStore } from "../src/cache/store.js";
import { createMcpServer } from "../src/mcp/server.js";
import { LocalFileSink } from "../src/tools/material-sink.js";
import { extractText, renderPages } from "../src/util/pdf.js";

it("先頭50ページの本文を順番に抽出し、同じ範囲を150 dpiのPNGに描画する", async () => {
  const document = new PDFDocument();
  const labels = Array.from({ length: 51 }, (_, i) => `Page${i + 1}`);
  for (const label of labels) {
    const page = document.beginPage(72, 36);
    const gradient = page.createLinearGradient(0, 0, 12, 0);
    gradient.addColorStop(0, "red");
    gradient.addColorStop(1, "blue");
    page.fillStyle = gradient;
    page.fillRect(0, 0, 12, 12);
    page.fillStyle = "black";
    page.fillText(label, 4, 26);
    document.endPage();
  }
  const pdf = document.close();
  expect((await extractText(pdf)).trim().split(/\n+/)).toEqual(labels.slice(0, 50));

  const images = await renderPages(pdf);
  expect(images).toHaveLength(50);
  const last = images[49]!;
  expect(last.mimeType).toBe("image/png");
  const bytes = Buffer.from(last.data, "base64");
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
    const meta = { fileName: material.fileName, bytes: pdf.length };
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
    expect(metadata(images.content[0])).toEqual({ ...meta, pages: 2, mode: "image" });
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
