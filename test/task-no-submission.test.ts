import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BrowserContext } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UtolClient } from "../src/browser/client.js";
import { establishSession, launchContext } from "../src/browser/session.js";
import { CacheStore } from "../src/cache/store.js";
import { registerTools } from "../src/tools/index.js";
import { LocalFileSink } from "../src/tools/material-sink.js";

vi.mock("../src/browser/session.js", () => ({
  establishSession: vi.fn(),
  launchContext: vi.fn(),
}));
vi.mock("../src/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/config.js")>()),
  minRequestIntervalMs: () => 0,
}));

const target = { idnumber: "2099_TEST_course-a", contentsId: "42", contentsType: "2" };
const courseCacheKey = `course:${target.idnumber}`;
const formPage = `<form id="onlineCourseForm"><input name="_csrf" value="test-token"></form>`;

// 状態リンクと非表示のソート値は、課題一覧のフォーム応答と同じ構造。
function row(status: string, course = target.idnumber, type = target.contentsType, id = target.contentsId) {
  return `<div>
    <div class="tasklist-title"><a href="/lms/course/examination/taketop?idnumber=${course}&amp;examinationId=${id}">練習問題</a></div>
    <div class="tasklist-status">
      <a class="noSubmissionData" data-idnumber="${course}" data-contentstype="${type}" data-contentid="${id}" data-nosubmissionflag="1">${status}</a>
      <div class="contents-hidden status">0</div>
    </div>
  </div>`;
}

function response(url: string, body: string) {
  return { url: () => url, text: async () => body, ok: () => true };
}

const get = vi.fn(async (url: string) =>
  response(url, url.endsWith("/timetable")
    ? `<div id="selectTimetable"></div><div class="timetable-course-top-btn" id="${target.idnumber}"><a>テスト科目</a></div>`
    : formPage + row("未提出", "2099_TEST_course-b")),
);
const post = vi.fn<(url: string, options: { form: FormData }) => Promise<ReturnType<typeof response>>>();

describe("set_task_no_submission", () => {
  let dataDir: string;
  let cache: CacheStore;
  let utol: UtolClient;
  let client: Client;
  let server: McpServer;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "utol-task-test-"));
    vi.stubEnv("UTOL_MCP_HOME", dataDir);
    vi.stubEnv("UTOL_MCP_CACHE_TTL_MS", "600000");
    post.mockReset();
    vi.mocked(launchContext).mockResolvedValue({
      pages: () => [{}],
      request: { get, post },
      close: async () => {},
    } as unknown as BrowserContext);
    vi.mocked(establishSession).mockResolvedValue(true);

    cache = new CacheStore();
    utol = new UtolClient();
    server = new McpServer({ name: "test-server", version: "1" });
    registerTools(server, { client: utol, cache, materialSink: new LocalFileSink() });
    client = new Client({ name: "test-client", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await seedCaches();
  });

  afterEach(async () => {
    await client.close();
    await server.close();
    await utol.close();
    await rm(dataDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function toggle(noSubmission: boolean, confirm = true, contentsType?: string) {
    return client.callTool({
      name: "set_task_no_submission",
      arguments: { idnumber: target.idnumber, contentsId: target.contentsId, noSubmission, confirm, contentsType },
    });
  }

  async function seedCaches() {
    await cache.set("tasks:all", ["cached-list"]);
    await cache.set(courseCacheKey, { assignments: ["cached-task"] });
  }

  async function expectCachesInvalidated() {
    expect(await cache.get("tasks:all")).toBeNull();
    expect(await cache.get(courseCacheKey)).toBeNull();
  }

  async function auditEntries() {
    const log = await readFile(join(dataDir, "audit.log"), "utf8");
    return log.trim().split("\n").map((line) => JSON.parse(line));
  }

  it("提出不要にした行を確認し、同じ行を未提出へ戻せる", async () => {
    let status = "未提出";
    post.mockImplementation(async (url, { form }) => {
      if (url.endsWith("/changeNoSubmission")) {
        status = form.get("noSubmissionFlag") === "1" ? "提出不要" : "未提出";
      }
      // 既定の一覧と同様、NOSUBMIT がないと提出不要の行は返らない。
      const visible = status !== "提出不要" || form.getAll("selectedSubmitStatus").includes("NOSUBMIT");
      return response(url, visible ? row(status) : "");
    });

    for (const noSubmission of [true, false]) {
      await seedCaches();
      const result = await toggle(noSubmission);
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
      expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({
        done: true,
        target: { ...target, currentNoSubmission: !noSubmission },
        newNoSubmission: noSubmission,
      });
      await expectCachesInvalidated();
    }

    expect(post.mock.calls.map(([url, { form }]) => [new URL(url).pathname, form.get("noSubmissionFlag")]))
      .toEqual([
        ["/lms/task", ""], ["/lms/task/changeNoSubmission", "1"],
        ["/lms/task", ""], ["/lms/task/changeNoSubmission", "0"],
      ]);
    for (const [_url, { form }] of post.mock.calls) {
      expect(form.getAll("selectedSubmitStatus")).toEqual(["UNSUBMIT", "SUBMIT", "SCORE", "COMMENT", "NOSUBMIT"]);
      expect(form.get("selectedContentType")).toBe("ALL");
      expect(form.get("selectedIdnumber")).toBe(target.idnumber);
      expect(form.get("_csrf")).toBe("test-token");
    }
    for (const index of [1, 3]) {
      const form = post.mock.calls[index]![1].form;
      expect(form.get("idnumber")).toBe(target.idnumber);
      expect(form.get("contentsType")).toBe(target.contentsType);
      expect(form.get("contentsId")).toBe(target.contentsId);
    }
    expect(await auditEntries()).toEqual([true, false].map((noSubmission) => expect.objectContaining({
      result: "ok",
      target: { ...target, noSubmission },
    })));
    await client.callTool({ name: "list_assignments", arguments: {} });
    expect(await cache.get("tasks:all")).toEqual([
      expect.objectContaining({ courseIdnumber: "2099_TEST_course-b" }),
    ]);
  });

  it("英語表示の未提出と提出不要の切り替えを確認できる", async () => {
    let status = "Not Submitted";
    post.mockImplementation(async (url, { form }) => {
      if (url.endsWith("/changeNoSubmission")) {
        status = form.get("noSubmissionFlag") === "1" ? "No Submission Required" : "Not Submitted";
      }
      return response(url, row(status));
    });

    for (const noSubmission of [true, false]) {
      const result = await toggle(noSubmission);
      expect(result.isError).not.toBe(true);
      expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({
        done: true,
        target: { ...target, currentNoSubmission: !noSubmission },
        newNoSubmission: noSubmission,
      });
    }
  });

  it.each([
    ["行が消えた", "", false],
    ["別コース", row("提出不要", "2099_TEST_course-b"), true],
    ["別種別", row("提出不要", target.idnumber, "1"), true],
    ["別項目", row("提出不要", target.idnumber, target.contentsType, "43"), true],
    ["表示状態が不明", row("処理中"), false],
    ["要求と異なる", row("未提出"), true],
    ["提出済みで未提出に戻っていない", row("採点済"), false],
    ["状態リンクに項目 ID がない", row("提出不要").replace(' data-contentid="42"', ""), true],
    ["同じ行が重複している", row("提出不要") + row("提出不要"), true],
    ["同じ行に異なる状態がある", row("提出不要") + row("未提出"), true],
  ] as const)("変更後の応答が %s の場合は失敗を返す", async (_reason, html, noSubmission) => {
    post.mockImplementation(async (url) => response(
      url,
      url.endsWith("/changeNoSubmission") ? html : row(noSubmission ? "未提出" : "提出不要"),
    ));
    const result = await toggle(noSubmission);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("変更後の状態") }]);
    expect(await auditEntries()).toEqual([
      expect.objectContaining({ result: "error", target: { ...target, noSubmission } }),
    ]);
    await expectCachesInvalidated();
  });

  it("変更リクエストの応答を受け取れなくても両方のキャッシュを無効にする", async () => {
    post.mockResolvedValueOnce(response("https://utol.ecc.u-tokyo.ac.jp/lms/task", row("未提出")));
    post.mockRejectedValueOnce(new Error("通信失敗"));
    expect((await toggle(true)).isError).toBe(true);
    await expectCachesInvalidated();
  });

  it("提出済みの行は切り替えない", async () => {
    post.mockImplementation(async (url) => response(url, row("採点済")));
    expect((await toggle(true)).isError).toBe(true);
    expect(post.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/lms/task"]);
  });

  it("プレビューでは提出不要の現在値を示し、実行や監査記録に進まない", async () => {
    post.mockImplementation(async (url) => response(url, row("提出不要")));
    const result = await toggle(false, false);
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({
      preview: true,
      target: { ...target, currentNoSubmission: true },
      willChangeTo: { noSubmission: false },
    });
    expect(post.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/lms/task"]);
    await expect(auditEntries()).rejects.toMatchObject({ code: "ENOENT" });
    expect(await cache.get("tasks:all")).toEqual(["cached-list"]);
    expect(await cache.get(courseCacheKey)).toEqual({ assignments: ["cached-task"] });
  });

  it("同じ項目 ID の種別が複数ある場合は指定された種別だけを扱う", async () => {
    post.mockImplementation(async (url) => response(
      url,
      row(url.endsWith("/changeNoSubmission") ? "提出不要" : "未提出") + row("未提出", target.idnumber, "1"),
    ));
    expect((await toggle(true)).isError).toBe(true);
    expect(post.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(["/lms/task"]);
    expect(await cache.get("tasks:all")).toEqual(["cached-list"]);
    expect((await toggle(true, true, target.contentsType)).isError).not.toBe(true);
  });
});
