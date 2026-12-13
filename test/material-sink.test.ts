import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalFileSink } from "../src/tools/material-sink.js";

const fileName = "lecture.pdf";
const buffer = Buffer.from("material bytes");

let root: string;
let originalCwd: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "utol-material-sink-"));
  await mkdir(join(root, "downloads", "existing"), { recursive: true });
  await mkdir(join(root, "abs-dir"));
  await mkdir(join(root, "cwd"));
  vi.stubEnv("UTOL_MCP_DOWNLOADS_DIR", join(root, "downloads"));
  // 相対指定がカレントディレクトリへ漏れていないかを空のディレクトリで確かめる。
  originalCwd = process.cwd();
  process.chdir(join(root, "cwd"));
});

afterEach(async () => {
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it.each([
  {
    label: "指定なし",
    destPath: () => undefined,
    expected: () => join(root, "downloads", fileName),
  },
  {
    label: "相対ファイル",
    destPath: () => "sub/renamed.pdf",
    expected: () => join(root, "downloads", "sub", "renamed.pdf"),
  },
  {
    label: "絶対ファイル",
    destPath: () => join(root, "out", "renamed.pdf"),
    expected: () => join(root, "out", "renamed.pdf"),
  },
  {
    label: "相対の末尾スラッシュ",
    destPath: () => "lesson/",
    expected: () => join(root, "downloads", "lesson", fileName),
  },
  {
    label: "既存の相対ディレクトリ",
    destPath: () => "existing",
    expected: () => join(root, "downloads", "existing", fileName),
  },
  {
    label: "絶対の末尾スラッシュ",
    destPath: () => `${join(root, "new-dir")}/`,
    expected: () => join(root, "new-dir", fileName),
  },
  {
    label: "既存の絶対ディレクトリ",
    destPath: () => join(root, "abs-dir"),
    expected: () => join(root, "abs-dir", fileName),
  },
])("LocalFileSink は$labelの指定を正しい場所に保存する", async ({ destPath, expected }) => {
  const result = await new LocalFileSink().deliver(
    { buffer, fileName, bytes: buffer.length },
    { destPath: destPath() },
  );

  expect(result).toEqual({ delivery: "saved", saved: expected(), fileName, bytes: buffer.length });
  expect(await readFile(expected())).toEqual(buffer);
  expect(await readdir(join(root, "cwd"))).toEqual([]);
});

it("既定ディレクトリが未作成の状態で '.' を指定してもディレクトリとして保存する", async () => {
  const freshDir = join(root, "fresh-downloads");
  vi.stubEnv("UTOL_MCP_DOWNLOADS_DIR", freshDir);
  const sink = new LocalFileSink();

  const first = await sink.deliver({ buffer, fileName, bytes: buffer.length }, { destPath: "." });
  const second = await sink.deliver({ buffer, fileName: "next.pdf", bytes: buffer.length }, {});

  expect(first).toEqual({ delivery: "saved", saved: join(freshDir, fileName), fileName, bytes: buffer.length });
  expect(second).toEqual({ delivery: "saved", saved: join(freshDir, "next.pdf"), fileName: "next.pdf", bytes: buffer.length });
  expect(await readFile(join(freshDir, fileName))).toEqual(buffer);
  expect(await readFile(join(freshDir, "next.pdf"))).toEqual(buffer);
});
