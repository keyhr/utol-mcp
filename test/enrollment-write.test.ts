import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CacheStore } from "../src/cache/store.js";
import { UTOL_PATHS } from "../src/config.js";
import { createMcpServer } from "../src/mcp/server.js";
import type { ToolDeps } from "../src/tools/index.js";

const idnumber = "2099_TEST_SAMPLE_01";
const enrollForm = `
  <form id="enrollParticipantForm">
    <input name="_csrf" value="csrf">
    <input name="idnumber" value="${idnumber}">
    <input name="rishunen" value="2099">
    <input name="kougicd" value="TEST01">
    <input name="kikancd" value="X">
  </form>`;

/**
 * UTOL を模した状態。writeTakesEffect が false なら書き込みは 2xx を返すが状態を変えない。
 * afterWrite は書き込み後の時間割の応答（時間割・200 のエラーページ・通信失敗）。
 */
function fakeUtol(
  enrolled: boolean,
  writeTakesEffect: boolean,
  afterWrite: "timetable" | "errorPage" | "unavailable" = "timetable",
) {
  const writes: string[] = [];
  const client = {
    getHtml: async (path: string) => {
      if (path === UTOL_PATHS.timetable) {
        if (writes.length > 0 && afterWrite === "errorPage") return "<main>エラーが発生しました</main>";
        if (writes.length > 0 && afterWrite === "unavailable") {
          throw new Error("GET /lms/timetable が失敗しました (HTTP 503)");
        }
        return '<div id="selectTimetable"></div>' +
          (enrolled ? `<div class="timetable-course-top-btn" id="${idnumber}"><a>架空の科目</a></div>` : "");
      }
      return enrolled ? "<main></main>" : enrollForm;
    },
    enrollCourse: async () => {
      writes.push("enroll");
      if (writeTakesEffect) enrolled = true;
    },
    unenrollCourse: async () => {
      writes.push("unenroll");
      if (writeTakesEffect) enrolled = false;
    },
  };
  return {
    writes,
    deps: { client, cache: new CacheStore() } as unknown as ToolDeps,
    recover: () => {
      afterWrite = "timetable";
    },
  };
}

async function call(deps: ToolDeps, name: string, args: Record<string, unknown>) {
  const server = createMcpServer(deps);
  const mcp = new Client({ name: "enrollment-test", version: "1.0.0" });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  try {
    return await mcp.callTool({ name, arguments: args }, CallToolResultSchema);
  } finally {
    await mcp.close();
  }
}

function text(result: Awaited<ReturnType<typeof call>>): string {
  const [content] = result.content;
  if (content?.type !== "text") throw new Error("テキスト応答ではありません");
  return content.text;
}

let home: string;

async function auditResults(): Promise<string[]> {
  const log = await readFile(join(home, "audit.log"), "utf8").catch(() => "");
  return log
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { result: string }).result);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "utol-enroll-"));
  process.env.UTOL_MCP_HOME = home;
});

afterEach(async () => {
  delete process.env.UTOL_MCP_HOME;
  await rm(home, { recursive: true, force: true });
});

describe.each([
  { tool: "register_course", enrolledBefore: false, write: "enroll" },
  { tool: "unregister_course", enrolledBefore: true, write: "unenroll" },
])("$tool", ({ tool, enrolledBefore, write }) => {
  it("confirm が無ければプレビューだけを返し、書き込みをしない", async () => {
    const utol = fakeUtol(enrolledBefore, true);
    const result = await call(utol.deps, tool, { idnumber });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toMatchObject({ preview: true });
    expect(utol.writes).toEqual([]);
    expect(await auditResults()).toEqual([]);
  });

  it("書き込み後の一覧で変更を確認できたら成功を返す", async () => {
    const utol = fakeUtol(enrolledBefore, true);
    const result = await call(utol.deps, tool, { idnumber, confirm: true });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toMatchObject({ done: true });
    expect(utol.writes).toEqual([write]);
    expect(await auditResults()).toEqual(["ok"]);
  });

  it("2xx でも一覧が変わらなければエラーを返し、監査ログに error を残す", async () => {
    const utol = fakeUtol(enrolledBefore, false);
    const result = await call(utol.deps, tool, { idnumber, confirm: true });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("UTOL で現在の状態を確認してください。");
    expect(utol.writes).toEqual([write]);
    expect(await auditResults()).toEqual(["error"]);
  });

  it("書き込み後の時間割が 200 のエラーページなら、成功を返さない", async () => {
    const utol = fakeUtol(enrolledBefore, false, "errorPage");
    const result = await call(utol.deps, tool, { idnumber, confirm: true });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("再実行する前に UTOL で現在の状態を確認してください。");
    expect(await auditResults()).toEqual(["error"]);
  });

  it("書き込み後の確認に失敗しても、次の一覧では変更後の状態を取り直す", async () => {
    const utol = fakeUtol(enrolledBefore, true, "unavailable");
    const result = await call(utol.deps, tool, { idnumber, confirm: true });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("再実行する前に UTOL で現在の状態を確認してください。");
    expect(await auditResults()).toEqual(["error"]);

    utol.recover();
    const courses = JSON.parse(text(await call(utol.deps, "list_courses", {}))) as { idnumber: string }[];
    expect(courses.some((c) => c.idnumber === idnumber)).toBe(!enrolledBefore);
  });
});
