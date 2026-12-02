import { PDFDocument, createCanvas, loadImage } from "@napi-rs/canvas";
import { expect, it } from "vitest";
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
