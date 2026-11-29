import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UtolClient } from "../src/browser/client.js";
import { CacheStore } from "../src/cache/store.js";
import { UTOL_PATHS } from "../src/config.js";
import { createMcpServer } from "../src/mcp/server.js";
import { LocalFileSink } from "../src/tools/material-sink.js";

const idnumber = "2099_TEST_SAMPLE_01";
const contentId = "1002";
const timetable = `
  <div class="timetable-course-top-btn" id="${idnumber}"><a>架空の科目</a></div>
  <div id="ctrl_menu_info">
    <a class="header-control-colomn" data1="1001" data2="${idnumber}"><span class="info_title">最初の連絡</span></a>
    <a class="header-control-colomn" data1="${contentId}" data2="${idnumber}"><span class="info_title">次回の予定</span></a>
  </div>`;
const course = `
  <div id="informationList">
    <div class="course-result-list">
      <a class="course-view-information-name" onclick="InfoDetailCourseTop(event,1001);">最初の連絡</a>
    </div>
    <div class="course-result-list">
      <a class="course-view-information-name" onclick="InfoDetailCourseTop(event,${contentId});">次回の予定</a>
    </div>
  </div>`;
const detail = { title: "次回の予定", body: "次回は演習を行います。\n筆記用具を持参してください。" };

describe("get_announcement", () => {
  const client = new UtolClient();
  const cache = new CacheStore();
  const mcp = new Client({ name: "announcement-test", version: "1.0.0" });
  const server = createMcpServer({ client, cache, materialSink: new LocalFileSink() });
  const read = vi.spyOn(client, "readAnnouncement");

  beforeEach(async () => {
    read.mockReset().mockResolvedValue(detail);
    vi.spyOn(client, "getHtml").mockImplementation(async (path) => {
      if (path === UTOL_PATHS.timetable) return timetable;
      if (path === `${UTOL_PATHS.course}?idnumber=${idnumber}`) return course;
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
  });

  async function call(name: string, args: Record<string, string> = {}) {
    return CallToolResultSchema.parse(await mcp.callTool({ name, arguments: args }));
  }

  function json(result: Awaited<ReturnType<typeof call>>) {
    const first = result.content[0];
    if (result.isError || first?.type !== "text") throw new Error("Expected a JSON tool response");
    return JSON.parse(first.text);
  }

  it.each(["list_announcements", "get_course"])("%s から選んだ1件の本文を取得する", async (name) => {
    const list = json(await call(name, name === "get_course" ? { idnumber } : {}));
    const announcements = name === "get_course" ? list.announcements : list;
    const selected = announcements[1];
    expect(selected).toMatchObject({ title: detail.title, courseIdnumber: idnumber, contentId });
    expect(selected).not.toHaveProperty("body");

    expect(json(await call("get_announcement", {
      idnumber: selected.courseIdnumber,
      contentId: selected.contentId,
    }))).toEqual({ courseIdnumber: idnumber, contentId, ...detail });
    expect(read.mock.calls).toEqual([[idnumber, contentId]]);
  });

  it("未受講のコースでは詳細を開かない", async () => {
    const result = await call("get_announcement", { idnumber: "2099_TEST_OTHER_01", contentId });
    expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("受講登録中") }] });
    expect(read).not.toHaveBeenCalled();
  });

  it("数字以外のお知らせ ID を拒否する", async () => {
    const result = await call("get_announcement", { idnumber, contentId: "invalid" });
    expect(result.isError).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});
