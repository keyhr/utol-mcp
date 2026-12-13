import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UtolClient } from "../src/browser/client.js";
import type { CacheStore } from "../src/cache/store.js";
import { UTOL_ORIGIN, UTOL_PATHS } from "../src/config.js";
import { createMcpServer } from "../src/mcp/server.js";

const idnumber = "2099_TEST_SAMPLE_01";
const otherCourse = "2099_TEST_OTHER_01";
const reportPath = (course: string, reportId: string) =>
  `/lms/course/report/submission?idnumber=${course}&reportId=${reportId}`;
// 講義ページだけ・課題一覧だけに載る課題を分け、どちらの出所の url も通ることを確かめる。
const coursePageReport = reportPath(idnumber, "1");
const taskListReport = reportPath(idnumber, "2");
const otherCourseReport = reportPath(otherCourse, "3");
const attr = (value: string) => value.replaceAll("&", "&amp;");

const pages = new Map([
  [UTOL_PATHS.timetable, `
    <div id="selectTimetable"></div>
    <div class="timetable-course-top-btn" id="${idnumber}"><a>架空の科目</a></div>
    <div class="div-table-cell-detail"><span>担当 甲</span><span>担当 乙</span></div>
    <div class="timetable-course-top-btn" id="${otherCourse}"><a>別の科目</a></div>`],
  [`${UTOL_PATHS.course}?idnumber=${idnumber}`, `
    <div id="materialList">
      <div class="course-result-list materialCss">
        <div class="course-view-material-file-name">
          <span class="resource_Id">123</span>
          <a class="material-file-name link-txt" href="https://example.edu/intro">解説動画</a>
        </div>
        <div class="course-view-material-update">2026/10/01</div>
      </div>
    </div>
    <div id="examinationList">
      <div class="course-result-list">
        <a class="course-view-examination-name" href="/lms/course/examination/taketop?idnumber=${idnumber}&amp;examinationId=9">理解度確認</a>
        <div class="course-view-examination-period">
          <span>2026/10/01 09:00 ～</span><span>2026/10/31 24:00</span>
        </div>
      </div>
    </div>
    <div id="reportList">
      <div class="course-result-list sortReportBlock">
        <a class="course-view-report-name" href="${attr(coursePageReport)}">講義ページの課題</a>
      </div>
    </div>`],
  [UTOL_PATHS.task, [taskListReport, otherCourseReport].map((href) => `
    <div><div class="tasklist-title"><a href="${attr(href)}">一覧の課題</a></div></div>`).join("")],
]);
const assignmentHtml = `
  <dl class="course-header-detail">
    <div class="contents-detail"><dt>タイトル</dt><dd><div>第1回レポート</div></dd></div>
  </dl>`;

/** getOrFetch の意味だけを持つメモリ上のキャッシュ（~/.utol-mcp には書かない）。 */
function memoryCache(): CacheStore {
  const store = new Map<string, unknown>();
  return {
    async getOrFetch<T>(key: string, fetcher: () => Promise<T>, opts?: { force?: boolean }): Promise<T> {
      if (!opts?.force && store.has(key)) return store.get(key) as T;
      const value = await fetcher();
      store.set(key, value);
      return value;
    },
    async set(key: string, value: unknown) {
      store.set(key, value);
    },
  } as unknown as CacheStore;
}

describe("get_assignment", () => {
  const getHtml = vi.fn(async (path: string) => {
    const html = pages.get(path);
    if (html === undefined) throw new Error(`想定外の UTOL パス: ${path}`);
    return html;
  });
  const renderHtml = vi.fn(async (_path: string) => assignmentHtml);
  let server: ReturnType<typeof createMcpServer>;
  let mcp: Client;

  beforeEach(async () => {
    getHtml.mockClear();
    renderHtml.mockClear();
    server = createMcpServer({
      client: { getHtml, renderHtml } as unknown as UtolClient,
      cache: memoryCache(),
      materialSink: { deliver: vi.fn() },
    });
    mcp = new Client({ name: "get-assignment-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
  });

  afterEach(async () => {
    await mcp.close();
    await server.close();
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    return CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
  }

  function json(result: Awaited<ReturnType<typeof call>>) {
    const first = result.content[0];
    if (result.isError || first?.type !== "text") throw new Error(`JSON 応答ではありません: ${JSON.stringify(result)}`);
    return JSON.parse(first.text);
  }

  it("講義詳細には時間割の担当教員、リンク教材、テストの締切も表示する", async () => {
    const course = json(await call("get_course", { idnumber }));
    expect(course.teachers).toEqual(["担当 甲", "担当 乙"]);
    expect(course.materials).toEqual([
      { title: "解説動画", url: "https://example.edu/intro", resourceId: null, updatedAt: "2026-10-01T00:00:00+09:00" },
    ]);
    expect(course.assignments).toContainEqual(expect.objectContaining({
      kind: "test", contentsId: "9", dueAt: "2026-11-01T00:00:00+09:00",
    }));
  });

  it("refresh 指定時は時間割の担当教員も再取得する", async () => {
    expect(json(await call("get_course", { idnumber })).teachers).toEqual(["担当 甲", "担当 乙"]);
    getHtml.mockImplementationOnce(async () => pages.get(UTOL_PATHS.timetable)!.replace("担当 甲", "担当 丙"));

    const refreshed = json(await call("get_course", { idnumber, refresh: true }));
    expect(refreshed.teachers).toEqual(["担当 丙", "担当 乙"]);
  });

  it("リンク教材の href が無効でも resourceId を返さず、テスト期限は終了日時を優先する", async () => {
    getHtml.mockImplementationOnce(async () => pages.get(UTOL_PATHS.timetable)!);
    getHtml.mockImplementationOnce(async () => `
      <div id="materialList">
        <div class="course-result-list materialCss">
          <div class="course-view-material-file-name">
            <span class="resource_Id">555</span>
            <label><a class="material-file-name link-txt" href="https://example.edu/wrapped">入れ子リンク</a></label>
          </div>
        </div>
        <div class="course-result-list materialCss">
          <div class="course-view-material-file-name">
            <span class="resource_Id">556</span>
            <a class="material-file-name link-txt" href="javascript:void(0)">無効リンク</a>
          </div>
        </div>
        <div class="course-result-list materialCss">
          <div class="course-view-material-file-name">
            <span class="resource_Id">557</span>
            <a class="material-file-name link-txt" href="">空リンク</a>
          </div>
        </div>
      </div>
      <div id="examinationList">
        <div class="course-result-list">
          <a class="course-view-examination-name" href="/lms/course/examination/taketop?idnumber=${idnumber}&amp;examinationId=11">期末テスト</a>
          <div class="examination-deadline">
            <div class="course-view-examination-period">
              <span>2026/10/01 09:00 ～</span><span>2026/10/31 24:00</span>
            </div>
          </div>
        </div>
      </div>`);

    const course = json(await call("get_course", { idnumber }));
    expect(course.materials).toEqual([
      { title: "入れ子リンク", url: "https://example.edu/wrapped", resourceId: null, updatedAt: null },
      { title: "無効リンク", resourceId: null, updatedAt: null },
      { title: "空リンク", resourceId: null, updatedAt: null },
    ]);
    expect(course.assignments).toContainEqual(expect.objectContaining({
      kind: "test", contentsId: "11", dueAt: "2026-11-01T00:00:00+09:00",
    }));
  });

  it("get_course が返した課題の url で詳細を開く", async () => {
    const [assignment] = json(await call("get_course", { idnumber })).assignments;
    expect(assignment.url).toBe(`${UTOL_ORIGIN}${coursePageReport}`);

    const detail = json(await call("get_assignment", { idnumber, url: assignment.url }));

    expect(detail).toMatchObject({ courseIdnumber: idnumber, title: "第1回レポート" });
    expect(renderHtml).toHaveBeenCalledTimes(1);
    expect(renderHtml).toHaveBeenCalledWith(coursePageReport, expect.anything());
  });

  it("list_assignments が返したこのコースの課題の url で詳細を開き、一覧を取り直さない", async () => {
    const tasks: Array<{ courseIdnumber: string; url: string }> = json(await call("list_assignments"));
    const { url } = tasks.find((t) => t.courseIdnumber === idnumber)!;
    getHtml.mockClear();

    const detail = json(await call("get_assignment", { idnumber, url }));

    expect(detail).toMatchObject({ courseIdnumber: idnumber, title: "第1回レポート" });
    expect(renderHtml).toHaveBeenCalledTimes(1);
    expect(renderHtml).toHaveBeenCalledWith(taskListReport, expect.anything());
    // 受講登録の確認に使う時間割だけを取得し、課題一覧も講義ページも取り直さない。
    expect(getHtml.mock.calls.map(([path]) => path)).toEqual([UTOL_PATHS.timetable]);
  });

  it.each([
    { label: "受講登録解除のパス", url: `/lms/course/alldelete/${idnumber}` },
    { label: "受講登録解除の絶対 URL", url: `${UTOL_ORIGIN}/lms/course/alldelete/${idnumber}` },
    { label: "別コースの課題 URL", url: `${UTOL_ORIGIN}${otherCourseReport}` },
  ])("このコースの課題として返していない URL（$label）は開かない", async ({ url }) => {
    const result = await call("get_assignment", { idnumber, url });

    expect(renderHtml).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("list_assignments") }],
    });
  });
});
