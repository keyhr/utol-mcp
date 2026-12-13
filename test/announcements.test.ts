import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { UtolClient } from "../src/browser/client.js";
import * as session from "../src/browser/session.js";
import { CacheStore } from "../src/cache/store.js";
import { UTOL_ORIGIN, UTOL_PATHS } from "../src/config.js";
import { createMcpServer } from "../src/mcp/server.js";
import { parseCourse } from "../src/parsers/course.js";
import { parseHeaderAnnouncements, parseHeaderUpdates } from "../src/parsers/header.js";
import { LocalFileSink } from "../src/tools/material-sink.js";

const idnumber = "2099_TEST_SAMPLE_01";
const otherCourse = "2099_TEST_OTHER_01";
const headerId = "1002";
const courseId = "1003";
const otherCourseOnlyId = "1004";
const coursePath = `${UTOL_PATHS.course}?idnumber=${idnumber}`;
const title = "次回の予定";
const details = new Map([
  [headerId, "ヘッダーに掲載されたお知らせの本文。"],
  [courseId, "コース内に掲載されたお知らせの本文。"],
]);
const detailPath = "/lms/coursetop/information/listdetail";
const header = `
  <div id="ctrl_menu_info">
    <a class="header-control-colomn" data1="10020" data2="${idnumber}"><span class="info_title">${title}</span></a>
    <a class="header-control-colomn" data1="${headerId}" data2="${otherCourse}"><span class="info_title">${title}</span></a>
    <a class="header-control-colomn" data1="${headerId}" data2="${idnumber}"><span class="info_title">${title}</span></a>
    <a class="header-control-colomn" data1="${otherCourseOnlyId}" data2="${otherCourse}"><span class="info_title">${title}</span></a>
  </div>`;
const timetable = `
  <div id="selectTimetable"></div>
  <div class="timetable timetable-course-top-btn" id="${idnumber}"><a>架空の科目</a></div>
  ${header}`;
const course = `
  ${header}
  <div id="informationList">
    <div class="course-result-list">
      <a class="course-view-information-name" onclick="InfoDetailCourseTop(event,10030);">${title}</a>
    </div>
    <div class="course-result-list">
      <a class="course-view-information-name" onclick=" InfoDetailCourseTop( event, ${courseId} ) ; return false;"> ${title} </a>
    </div>
  </div>
  <form id="courseTopForm">
    <input type="hidden" name="idnumber" value="${idnumber}">
    <input type="hidden" name="informationId" id="informationId">
  </form>
  <div id="info_detail_view"></div>
  <script>
    function InfoDetailCourseTop(event, id) {
      event.preventDefault();
      document.querySelector("#informationId").value = id;
      const form = new FormData(document.querySelector("#courseTopForm"));
      fetch("${detailPath}?" + new URLSearchParams(form))
        .then(response => response.text())
        .then(html => { document.querySelector("#info_detail_view").innerHTML = html; });
    }
  </script>`;

describe("get_announcement", () => {
  let browser: Browser;
  let client: UtolClient;
  const cache = new CacheStore();
  const mcp = new Client({ name: "announcement-test", version: "1.0.0" });
  const detailRequests: Array<[string | null, string | null]> = [];
  let server: ReturnType<typeof createMcpServer>;

  beforeAll(async () => {
    browser = await chromium.launch();
  });

  // Playwright は Chromium の終了を最大30秒待つ。後片付けの前に Vitest が打ち切らないようにする。
  afterAll(async () => {
    await browser?.close();
  }, 35_000);

  async function openCourseFixture() {
    const context = await browser.newContext();
    // ブラウザ内の通信はすべて合成応答に閉じ、詳細取得の ID の組を記録する。
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== UTOL_ORIGIN || request.method() !== "GET") return route.abort();
      const path = url.pathname + url.search;
      if (path === UTOL_PATHS.timetable) return route.fulfill({ contentType: "text/html", body: timetable });
      if (path === coursePath) return route.fulfill({ contentType: "text/html", body: course });
      if (url.pathname === detailPath) {
        const requestedId = url.searchParams.get("informationId");
        const requestedCourse = url.searchParams.get("idnumber");
        detailRequests.push([requestedCourse, requestedId]);
        const body = requestedId && details.get(requestedId);
        return route.fulfill({
          contentType: "text/html",
          body: `<div id="info_preview_coursetop"><h2 id="osiraseTitle">${title}</h2>
            <div id="topInofrmationDetailParts"><div class="ql-editor">${body ?? ""}</div></div></div>`,
        });
      }
      return route.abort();
    });
    return context;
  }

  beforeEach(async () => {
    detailRequests.length = 0;
    vi.spyOn(session, "launchContext").mockImplementation(openCourseFixture);
    client = new UtolClient();
    server = createMcpServer({ client, cache, materialSink: new LocalFileSink() });
    vi.spyOn(client, "getHtml").mockImplementation(async (path) => {
      if (path === UTOL_PATHS.timetable) return timetable;
      if (path === coursePath) return course;
      throw new Error(`Unexpected UTOL path: ${path}`);
    });
    vi.spyOn(cache, "get").mockResolvedValue(null);
    vi.spyOn(cache, "set").mockResolvedValue(undefined);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
  });

  afterEach(async () => {
    await mcp.close();
    await server.close();
    await client.close();
    vi.restoreAllMocks();
    expect(browser.contexts().length).toBe(0);
  });

  async function call(name: string, args: Record<string, string> = {}) {
    return CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
  }

  function json(result: Awaited<ReturnType<typeof call>>) {
    const first = result.content[0];
    if (result.isError || first?.type !== "text") throw new Error("Expected a JSON tool response");
    return JSON.parse(first.text);
  }

  it.each([
    { name: "list_announcements", contentId: headerId, selectedIndex: 2 },
    { name: "get_course", contentId: courseId, selectedIndex: 1 },
  ])("$name で選んだ1件の本文を取得する", async ({ name, contentId, selectedIndex }) => {
    const list = json(await call(name, name === "get_course" ? { idnumber } : {}));
    const announcements = name === "get_course" ? list.announcements : list;
    const selected = announcements[selectedIndex];
    expect(selected).toMatchObject({ title, courseIdnumber: idnumber, contentId });
    expect(selected).not.toHaveProperty("body");

    expect(json(await call("get_announcement", {
      idnumber: selected.courseIdnumber,
      contentId: selected.contentId,
    }))).toEqual({ courseIdnumber: idnumber, contentId, title, body: details.get(contentId) });
    expect(detailRequests).toEqual([[idnumber, contentId]]);
  });

  it.each([otherCourseOnlyId, "100"])("指定コースに ID %s が見つからなければ詳細を取得しない", async (contentId) => {
    const result = await call("get_announcement", { idnumber, contentId });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("見つかりません") }] });
    expect(detailRequests).toEqual([]);
  });

  it("未受講のコースでは詳細を開かない", async () => {
    const read = vi.spyOn(client, "readAnnouncement");
    const result = await call("get_announcement", { idnumber: otherCourse, contentId: headerId });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("受講登録中") }] });
    expect(read).not.toHaveBeenCalled();
  });

  it("数字以外のお知らせ ID を拒否する", async () => {
    const read = vi.spyOn(client, "readAnnouncement");
    const result = await call("get_announcement", { idnumber, contentId: "invalid" });
    expect(result.isError).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("お知らせの掲載日時", () => {
  it("ヘッダーは件名中の日付を掲載日時にせず、専用欄の日時だけを使う", () => {
    const html = `
      <div id="ctrl_menu_info">
        <a class="header-control-colomn" data1="2001" data2="${idnumber}"><span class="info_title">2099/01/20 休講のお知らせ</span></a>
        <a class="header-control-colomn" data1="2002" data2="${idnumber}"><span class="info_title">${title}</span><span class="info_date">2099/01/10 10:00</span></a>
        <a class="header-control-colomn" data1="2005" data2="${idnumber}"><span class="info_title"><span class="event-date">2099/01/20</span> 休講のお知らせ</span></a>
      </div>
      <div id="ctrl_menu_notification">
        <a class="header-control-colomn" href="/updateinfo/transition?module=info&amp;idnumber=${idnumber}">2099/01/09 08:30 お知らせが更新されました</a>
      </div>`;
    expect(parseHeaderAnnouncements(html).map((a) => a.postedAt)).toEqual([null, "2099-01-10T10:00:00+09:00", null]);
    expect(parseHeaderUpdates(html).map((u) => u.at)).toEqual(["2099-01-09T08:30:00+09:00"]);
  });

  it("講義のお知らせは掲載期間の開始日時を掲載日時にする", () => {
    const html = `
      <div id="informationList">
        <div class="course-result-list">
          <a class="course-view-information-name" onclick="InfoDetailCourseTop(event,2003);">${title}</a>
          <div class="course-view-information-period"><span>2099/01/11 15:32</span><span class="contents-time-to"></span><span>2099/01/14 09:00</span></div>
        </div>
        <div class="course-result-list">
          <a class="course-view-information-name" onclick="InfoDetailCourseTop(event,2004);">${title}</a>
          <span class="course-view-information-update">2099/01/05 08:00</span>
        </div>
        <div class="course-result-list">
          <a class="course-view-information-name" onclick="InfoDetailCourseTop(event,2006);">${title}</a>
          <span class="course-view-information-update-icon">NEW</span>
          <span class="course-view-information-update">2099/01/13 08:00</span>
          <div class="course-view-information-period"><span>2099/01/11 15:32</span><span class="contents-time-to"></span><span>2099/01/14 09:00</span></div>
        </div>
      </div>`;
    expect(parseCourse(html, idnumber).announcements.map((a) => a.postedAt)).toEqual([
      "2099-01-11T15:32:00+09:00",
      "2099-01-05T08:00:00+09:00",
      "2099-01-11T15:32:00+09:00",
    ]);
  });
});
