import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { AUTH_STATUS_TTL_MS, UTOL_PATHS } from "../config.js";
import { AccessBoundaryError, NotAuthenticatedError, UtolError } from "../errors.js";
import { logger } from "../logger.js";
import { nowJstIso } from "../util/datetime.js";
import type { UtolClient } from "../browser/client.js";
import type { CacheStore } from "../cache/store.js";
import { parseTimetable } from "../parsers/timetable.js";
import { parseTaskList, parseTaskCsrf } from "../parsers/taskList.js";
import { parseMessages } from "../parsers/messages.js";
import { parseEnrollForm } from "../parsers/course.js";
import { parseHeaderAnnouncements, parseHeaderUpdates } from "../parsers/header.js";
import { auditWrite } from "../audit.js";
import { parseCourse } from "../parsers/course.js";
import { parseSyllabus } from "../parsers/syllabus.js";
import { parseSearchResults } from "../parsers/search.js";
import { parseAssignment } from "../parsers/assignment.js";
import type { AssignmentSummary, CourseSummary } from "../schemas/index.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { readPdf } from "../util/pdf.js";
import type { Material, MaterialSink } from "./material-sink.js";

export interface ToolDeps {
  client: UtolClient;
  cache: CacheStore;
  /** 教材ファイルの配送戦略（stdio=ディスク保存 / HTTP=一時URL）。 */
  materialSink: MaterialSink;
}

/** 成功結果を JSON テキストとして返す。 */
function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/**
 * OAuth スコープでツールが許可されているか検証する。
 * stdio 接続時は authInfo が存在しないためスキップする。
 */
function assertToolAllowed(toolName: string, extra: { authInfo?: AuthInfo }): void {
  if (!extra.authInfo) return;
  const scopes = extra.authInfo.scopes;
  if (scopes.length === 0) return;
  if (!scopes.includes(`tool:${toolName}`)) {
    throw new AccessBoundaryError(
      `ツール "${toolName}" はこのセッションでは許可されていません。認可時に許可するツールを選択してください。`,
    );
  }
}

/** エラーを「次に何をすべきか」を添えて返す。 */
function fail(err: unknown): CallToolResult {
  if (err instanceof NotAuthenticatedError) {
    return {
      isError: true,
      content: [{ type: "text", text: `${err.message}\n${err.hint}` }],
    };
  }
  if (err instanceof UtolError) {
    return { isError: true, content: [{ type: "text", text: err.message }] };
  }
  const message = err instanceof Error ? err.message : String(err);
  logger.error("ツール実行エラー", { message });
  return { isError: true, content: [{ type: "text", text: `エラー: ${message}` }] };
}

/** 受講登録済みコース一覧を（キャッシュ優先で）取得する。 */
async function fetchCourses(deps: ToolDeps, force = false): Promise<CourseSummary[]> {
  return deps.cache.getOrFetch(
    "courses:timetable",
    async () => parseTimetable(await deps.client.getHtml(UTOL_PATHS.timetable)),
    { force },
  );
}

/** コース詳細（講義ページ）を（キャッシュ優先で）取得する。 */
async function fetchCourseDetail(deps: ToolDeps, idnumber: string, force = false) {
  return deps.cache.getOrFetch(
    `course:${idnumber}`,
    async () =>
      parseCourse(
        await deps.client.getHtml(`${UTOL_PATHS.course}?idnumber=${encodeURIComponent(idnumber)}`),
        idnumber,
      ),
    { force },
  );
}

/** 全科目横断の課題一覧を（キャッシュ優先で）取得する。 */
async function fetchTaskList(deps: ToolDeps, force = false) {
  return deps.cache.getOrFetch(
    "tasks:all",
    async () => parseTaskList(await deps.client.getHtml(UTOL_PATHS.task)),
    { force },
  );
}

/**
 * 受講登録中コースであることを保証する（保護された内部コンテンツ向けガード）。
 * 受講登録外コースの内部ページ取得を方針上ブロックする。
 */
async function assertEnrolled(deps: ToolDeps, idnumber: string): Promise<void> {
  const courses = await fetchCourses(deps);
  if (!courses.some((c) => c.idnumber === idnumber)) {
    throw new AccessBoundaryError(
      `コース ${idnumber} は受講登録中の一覧に見つかりません。` +
        "受講登録外コースの教材・課題等の内部コンテンツは取得できません（公開情報はシラバス/検索を利用してください）。",
    );
  }
}

/** 切替用の識別子が一致する行を一意に特定する。 */
function findToggleTask(
  html: string,
  idnumber: string,
  contentsId: string,
  contentsType?: string,
): AssignmentSummary | undefined {
  // 一覧表示用の重複排除を省き、元の行数で一意性を確認する。
  const matches = parseTaskList(html, false).filter(
    (task) =>
      task.courseIdnumber === idnumber &&
      task.contentsId === contentsId &&
      task.contentsType !== null &&
      (contentsType === undefined || task.contentsType === contentsType),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * 書き込み後に時間割を再取得し、受講登録の状態が期待どおりかを確かめる。
 * UTOL はエラーページを 200 で返すことがあるため、HTTP の成否だけでは判定しない。
 */
async function assertEnrollmentState(
  deps: ToolDeps,
  idnumber: string,
  expectEnrolled: boolean,
): Promise<void> {
  const action = expectEnrolled ? "受講登録" : "受講登録解除";
  let courses: CourseSummary[];
  try {
    courses = await fetchCourses(deps, true);
  } catch (err) {
    throw new UtolError(
      `コース ${idnumber} の${action}を送信しましたが、結果を確認できませんでした` +
        `（${err instanceof Error ? err.message : String(err)}）。` +
        "変更が反映された可能性があるため、再実行する前に UTOL で現在の状態を確認してください。",
    );
  }
  if (courses.some((c) => c.idnumber === idnumber) !== expectEnrolled) {
    throw new UtolError(
      `コース ${idnumber} の${action}を確認できませんでした。UTOL で現在の状態を確認してください。`,
    );
  }
}

/**
 * resourceId から教材のバイト列を取得する（get_material / download_material 共用）。
 * 受講登録の確認・コース詳細からの教材解決・ダウンロードまでを行う。
 */
async function fetchMaterial(
  deps: ToolDeps,
  idnumber: string,
  resourceId: string,
): Promise<Material> {
  await assertEnrolled(deps, idnumber);
  const course = await deps.cache.getOrFetch(`course:${idnumber}`, async () =>
    parseCourse(
      await deps.client.getHtml(`${UTOL_PATHS.course}?idnumber=${encodeURIComponent(idnumber)}`),
      idnumber,
    ),
  );
  const material = course.materials.find((m) => m.resourceId === resourceId);
  if (!material) {
    throw new UtolError(`resourceId=${resourceId} の教材が見つかりません。`);
  }
  if (!material.fileName || !material.objectName || !material.contentId) {
    throw new UtolError("この教材はダウンロードに必要な情報を欠いています。");
  }
  const { bytes, buffer } = await deps.client.downloadMaterial({
    idnumber,
    fileName: material.fileName,
    objectName: material.objectName,
    resourceId,
    contentId: material.contentId,
    endDate: material.openEndDate,
  });
  return { buffer, fileName: material.fileName, bytes };
}

export function registerTools(server: McpServer, deps: ToolDeps): void {
  // --- auth_status ---
  server.tool(
    "auth_status",
    "UTOL にログイン済みかを確認する（ログイン状態・認証状態・セッション有効性・login status）。" +
      "未ログインなら手動ログインを案内する（自動ログインはしない）。",
    {},
    async (_args, extra) => {
      try {
        assertToolAllowed("auth_status", extra);
        const authenticated = await deps.cache.getOrFetch(
          "auth:status",
          async () => {
            await deps.client.getHtml(UTOL_PATHS.timetable);
            return true;
          },
          { ttlMs: AUTH_STATUS_TTL_MS },
        ).catch((err) => {
          if (err instanceof NotAuthenticatedError) return false;
          throw err;
        });
        return ok({
          authenticated,
          checkedAt: nowJstIso(),
          hint: authenticated ? null : "ターミナルで `utol-mcp login` を実行してください。",
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- list_courses ---
  server.tool(
    "list_courses",
    "受講登録している講義の一覧を取得する（履修中の授業・科目・時間割・登録している講義・courses・timetable）。" +
      "各コースの idnumber・name・teachers・day・year・url を返す。ログイン必須。" +
      "1 つの講義の詳細（教材・課題・お知らせ）は get_course。",
    {
      refresh: z.boolean().optional().describe("true でキャッシュを無視して再取得"),
    },
    async ({ refresh }, extra) => {
      try {
        assertToolAllowed("list_courses", extra);
        const courses = await fetchCourses(deps, refresh === true);
        // 出力を軽量化（コンテキスト膨張を防ぐ）
        return ok(
          courses.map((c) => ({
            idnumber: c.idnumber,
            name: c.name,
            teachers: c.teachers,
            day: c.dayPeriod?.day ?? null,
            year: c.year,
            url: c.url,
          })),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- get_course ---
  server.tool(
    "get_course",
    "1 つの講義の詳細（お知らせ・教材/資料一覧・課題一覧）を取得する" +
      "（授業ページ・科目ページ・講義トップ・course detail）。受講登録中コースのみ。" +
      "お知らせ本文は get_announcement、教材の中身は get_material、課題の詳細は get_assignment、講義の一覧は list_courses。",
    {
      idnumber: z.string().describe("コースの idnumber（例: 2025_0340_FEN-EE3902E1_01）"),
      refresh: z.boolean().optional(),
    },
    async ({ idnumber, refresh }, extra) => {
      try {
        assertToolAllowed("get_course", extra);
        await assertEnrolled(deps, idnumber);
        const detail = await fetchCourseDetail(deps, idnumber, refresh === true);
        // 出力を軽量化: download_material は内部で resourceId から再取得するため、
        // ここでは要点のみ返す（objectName 等の内部パスは出力しない）。
        return ok({
          idnumber: detail.idnumber,
          name: detail.name,
          teachers: detail.teachers,
          syllabusUrl: detail.syllabusUrl,
          url: detail.url,
          announcements: detail.announcements,
          materials: detail.materials.map((m) => ({
            title: m.title,
            resourceId: m.resourceId,
            updatedAt: m.updatedAt,
          })),
          assignments: detail.assignments.map((a) => ({
            title: a.title,
            kind: a.kind,
            dueAt: a.dueAt,
            statusText: a.statusText,
            submitted: a.submitted,
            noSubmission: a.noSubmission,
            contentsId: a.contentsId,
            url: a.url,
          })),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- get_announcement ---
  server.tool(
    "get_announcement",
    "受講登録中のコースのお知らせ1件の件名と本文（テキスト）を取得する。" +
      "list_announcements または get_course の announcements から対象を選ぶ。",
    {
      idnumber: z.string().describe("お知らせの courseIdnumber"),
      contentId: z.string().regex(/^\d+$/).describe("お知らせの contentId"),
    },
    async ({ idnumber, contentId }, extra) => {
      try {
        assertToolAllowed("get_announcement", extra);
        await assertEnrolled(deps, idnumber);
        const detail = await deps.client.readAnnouncement(idnumber, contentId);
        if (!detail) throw new UtolError("指定されたお知らせがヘッダーにもコース内にも見つかりません。");
        return ok({ courseIdnumber: idnumber, contentId, ...detail });
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- list_assignments ---
  server.tool(
    "list_assignments",
    "全科目を横断した課題・テストの一覧と締切を取得する" +
      "（宿題・レポート・課題・小テスト・提出物・やること・締切・期限・deadline・todo）。" +
      "各課題の title・courseName・kind（assignment/test/questionnaire）・dueAt・statusText（画面の表示）・submitted・noSubmission・contentsId・url を返す。ログイン必須。" +
      "特定コース単位は get_course、個別課題の詳細（本文・添付）は get_assignment。",
    { refresh: z.boolean().optional().describe("true でキャッシュを無視して再取得") },
    async ({ refresh }, extra) => {
      try {
        assertToolAllowed("list_assignments", extra);
        return ok(await fetchTaskList(deps, refresh === true));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- get_assignment ---
  server.tool(
    "get_assignment",
    "1 つの課題の詳細（説明本文・締切・添付ファイル・提出状況）を取得する" +
      "（宿題・レポート・提出物の中身/内容・assignment detail）。" +
      "読み取りのみ・受講登録済みコースのみ。全科目の課題一覧は list_assignments。",
    {
      idnumber: z.string().describe("コースの idnumber"),
      url: z.string().describe("課題詳細ページの URL（list_assignments/get_course の url）"),
    },
    async ({ idnumber, url }, extra) => {
      try {
        assertToolAllowed("get_assignment", extra);
        await assertEnrolled(deps, idnumber);
        const html = await deps.client.renderHtml(await assignmentPath(deps, idnumber, url), {
          waitFor: ".ql-editor",
        });
        return ok(parseAssignment(html, idnumber));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- get_syllabus ---
  server.tool(
    "get_syllabus",
    "シラバスを取得する（UTAS のシラバス参照ページ。授業計画・講義概要・成績評価方法・教科書・履修要件・syllabus）。" +
      "公開情報のため受講登録外コースも取得可。" +
      "受講登録済みコースは idnumber のみで可。受講登録外コースは search_courses が返す syllabusUrl を渡す。",
    {
      idnumber: z.string().describe("コースの idnumber"),
      syllabusUrl: z
        .string()
        .optional()
        .describe("UTAS シラバス URL（search_courses の syllabusUrl）。受講登録外コースはこちらを渡す。"),
    },
    async ({ idnumber, syllabusUrl }, extra) => {
      try {
        assertToolAllowed("get_syllabus", extra);
        // 受講登録済みコースは、コースページから UTAS シラバスリンクを取得する。
        let url = syllabusUrl;
        if (!url) {
          const course = await deps.cache.getOrFetch(`course:${idnumber}`, async () =>
            parseCourse(
              await deps.client.getHtml(
                `${UTOL_PATHS.course}?idnumber=${encodeURIComponent(idnumber)}`,
              ),
              idnumber,
            ),
          );
          if (!course.syllabusUrl) {
            throw new UtolError(
              "このコースのシラバスリンクが見つかりません。受講登録外の場合は search_courses の syllabusUrl を指定してください。",
            );
          }
          url = course.syllabusUrl;
        }
        const syllabus = await deps.cache.getOrFetch(`syllabus:${idnumber}`, async () =>
          parseSyllabus(await deps.client.getSyllabusHtml(url!), idnumber, url!),
        );
        return ok(syllabus);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- search_courses ---
  server.tool(
    "search_courses",
    "UTOL のコース検索（授業を探す・科目検索・講義検索・履修していない授業を調べる・course search）。" +
      "キーワード・教員名・年度で検索。受講登録外コースも対象だが、返却は公開カタログ情報" +
      "（名称・教員・開講期・開講組織・概要・リンク）のみ。受講中コースの一覧は list_courses。",
    {
      keyword: z.string().optional().describe("フリーワード（コース名・教員名・概要）"),
      teacher: z.string().optional().describe("教員名"),
      year: z.number().int().optional().describe("開講年度"),
      limit: z.number().int().min(1).max(100).optional().describe("最大件数（既定30）"),
    },
    async (args, extra) => {
      try {
        assertToolAllowed("search_courses", extra);
        // 注: 検索は POST + 隠しフォームトークンの可能性が高い。
        // 技術検証スパイクで実エンドポイントとパラメータを確定し、ここを実装する。
        const results = await searchCourses(deps, args);
        const limit = args.limit ?? 30;
        return ok(results.slice(0, limit));
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- get_material （内容を LLM コンテキストへ取り込む＝読む用途） ---
  server.tool(
    "get_material",
    "教材ファイルの内容を LLM が読める形式で返す（教材・資料・スライド・レジュメ・講義プリント・配布資料・PDF を読む/要約する/解析する用途）。単一・オンデマンド。" +
      "受講登録済みコースのみ。get_course の materials[].resourceId で対象を指定する。" +
      "PDF は総ページ数と返却範囲も返す。" +
      "ファイルとして手元に残したい場合は download_material を使う。",
    {
      idnumber: z.string().describe("コースの idnumber"),
      resourceId: z.string().describe("教材の resourceId（get_course の materials[].resourceId）"),
      mode: z
        .enum(["text", "image"])
        .optional()
        .describe("返却形式。text=テキスト抽出（既定）、image=ページ画像化。PDF以外のファイルは自動判定。"),
    },
    async ({ idnumber, resourceId, mode }, extra) => {
      try {
        assertToolAllowed("get_material", extra);
        const material = await fetchMaterial(deps, idnumber, resourceId);
        return await materialToContent(material.buffer, material.fileName, material.bytes, mode ?? "text");
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- download_material （生ファイルをクライアントのローカルへ届ける＝保存用途） ---
  server.tool(
    "download_material",
    "教材ファイルをクライアントのローカルへダウンロードする（資料・スライド・PDF・docx/xlsx/zip 等をファイルとして保存/残す用途・download・save）。単一・オンデマンド。" +
      "受講登録済みコースのみ。get_course の materials[].resourceId で対象を指定する。" +
      "stdio 接続ではサーバーローカルのディスクへ保存し、HTTP 接続では取得用の一時 URL を返す。" +
      "内容を読みたいだけなら get_material を使う。",
    {
      idnumber: z.string().describe("コースの idnumber"),
      resourceId: z.string().describe("教材の resourceId（get_course の materials[].resourceId）"),
      destPath: z
        .string()
        .optional()
        .describe(
          "保存先パス（stdio のみ有効）。省略時は既定ダウンロードディレクトリへ保存。HTTP 接続では無視される。",
        ),
    },
    async ({ idnumber, resourceId, destPath }, extra) => {
      try {
        assertToolAllowed("download_material", extra);
        const material = await fetchMaterial(deps, idnumber, resourceId);
        const result = await deps.materialSink.deliver(material, { destPath });
        return ok(result);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- list_announcements （時間割ヘッダーの吹き出し＝お知らせ） ---
  server.tool(
    "list_announcements",
    "お知らせ一覧を取得する（時間割ヘッダー左上の吹き出しアイコン。教員・事務からの連絡/掲示/通知・announcements）。" +
      "各お知らせの title・postedAt・courseIdnumber・contentId を返す。受講中コースのお知らせ本文は get_announcement。ログイン必須。" +
      "※教材追加・提出等の『最近の活動』は list_updates、個人宛メッセージは list_messages。",
    { refresh: z.boolean().optional().describe("true でキャッシュを無視して再取得") },
    async ({ refresh }, extra) => {
      try {
        assertToolAllowed("list_announcements", extra);
        const items = await deps.cache.getOrFetch(
          "announcements:header",
          async () => parseHeaderAnnouncements(await deps.client.getHtml(UTOL_PATHS.timetable)),
          { force: refresh === true },
        );
        return ok(items);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- list_updates （時間割ヘッダーのベル＝更新情報・最近の活動） ---
  server.tool(
    "list_updates",
    "更新情報＝最近の活動を取得する（時間割ヘッダー左上のベルアイコン。教材追加・課題追加・提出・お知らせ等の通知/アクティビティ・updates・activity・new）。" +
      "各更新の text・module・action・courseIdnumber・at を返す。ログイン必須。" +
      "※教員からのお知らせ本体は list_announcements、個人宛メッセージは list_messages。",
    { refresh: z.boolean().optional().describe("true でキャッシュを無視して再取得") },
    async ({ refresh }, extra) => {
      try {
        assertToolAllowed("list_updates", extra);
        const items = await deps.cache.getOrFetch(
          "updates:header",
          async () => parseHeaderUpdates(await deps.client.getHtml(UTOL_PATHS.timetable)),
          { force: refresh === true },
        );
        return ok(items);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- list_messages ---
  server.tool(
    "list_messages",
    "メッセージ一覧を取得する（UTOL のメッセージ＝inquiry。個人宛の問い合わせ/連絡・受信箱・messages・inbox）。" +
      "各メッセージの title・participant・status（未読/既読/回答済）・courseName・createdAt・updatedAt・url を返す。本文は含まない。ログイン必須。" +
      "※全体向けお知らせは list_announcements、活動通知は list_updates。",
    { refresh: z.boolean().optional().describe("true でキャッシュを無視して再取得") },
    async ({ refresh }, extra) => {
      try {
        assertToolAllowed("list_messages", extra);
        const messages = await deps.cache.getOrFetch(
          "messages:all",
          async () => parseMessages(await deps.client.getHtml("/lms/inquiry_list")),
          { force: refresh === true },
        );
        return ok(messages);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // --- set_task_no_submission （書き込み操作・ガードレール付き） ---
  server.tool(
    "set_task_no_submission",
    "課題の「提出不要」フラグを変更する（提出不要⇔未提出、可逆。課題を提出不要にする/未提出に戻す・非表示/done扱いにする）。" +
      "【書き込み操作】confirm:true が無い場合は実行せずプレビューを返す。実行は監査ログに記録される。",
    {
      idnumber: z.string().describe("コースの idnumber"),
      contentsId: z.string().describe("課題の contentsId（list_assignments の contentsId または id）"),
      noSubmission: z.boolean().describe("true=提出不要にする / false=未提出に戻す"),
      contentsType: z.string().optional().describe(
        "省略時は対象行から特定。同じ項目 ID が複数の種別にある場合は list_assignments の contentsType を指定",
      ),
      confirm: z.boolean().optional().describe("true で実際に変更を実行。省略時はプレビューのみ。"),
    },
    async ({ idnumber, contentsId, noSubmission, contentsType, confirm }, extra) => {
      const auditTarget = { idnumber, contentsId, contentsType, noSubmission };
      try {
        assertToolAllowed("set_task_no_submission", extra);
        await assertEnrolled(deps, idnumber);
        const csrf = parseTaskCsrf(await deps.client.getHtml(UTOL_PATHS.task));
        if (!csrf) throw new UtolError("CSRF トークンを取得できませんでした。");
        const listHtml = await deps.client.getTaskListForCourse(idnumber, csrf);
        const target = findToggleTask(listHtml, idnumber, contentsId, contentsType);
        if (!target?.contentsType || target.noSubmission === null || target.submitted === true) {
          throw new UtolError("対象課題の現在の状態を確認できませんでした。コース・種別・項目を確認してください。");
        }
        const resolvedType = target.contentsType;
        auditTarget.contentsType = resolvedType;

        const preview = {
          action: "set_task_no_submission",
          target: {
            idnumber,
            contentsId,
            contentsType: resolvedType,
            title: target.title,
            course: target.courseName,
            currentNoSubmission: target.noSubmission,
          },
          willChangeTo: { noSubmission },
          reversible: true,
          reversibleNote: "この操作は可逆です（提出不要⇔未提出）。再実行で元に戻せます。",
        };

        if (confirm !== true) {
          return ok({
            preview: true,
            note: "これはプレビューです。実行するには confirm:true を指定してください。",
            ...preview,
          });
        }

        const updatedHtml = await deps.client.changeTaskNoSubmission({
          idnumber,
          contentsId,
          contentsType: resolvedType,
          noSubmission,
          csrf,
        }).finally(() =>
          // 応答が得られなくても変更済みの場合があるため、両方の一覧を再取得できるようにする。
          Promise.all([deps.cache.invalidate("tasks:all"), deps.cache.invalidate(`course:${idnumber}`)]),
        );
        const updated = findToggleTask(updatedHtml, idnumber, contentsId, resolvedType);
        if (updated?.noSubmission == null) {
          throw new UtolError("対象課題の変更後の状態を確認できませんでした。UTOL で現在の状態を確認してください。");
        }
        if (updated.noSubmission !== noSubmission || updated.submitted === true) {
          throw new UtolError("対象課題の変更後の状態が指定と一致しません。UTOL で現在の状態を確認してください。");
        }
        await auditWrite({
          action: "set_task_no_submission",
          target: auditTarget,
          result: "ok",
        });
        return ok({
          done: true,
          ...preview,
          newNoSubmission: updated.noSubmission,
        });
      } catch (err) {
        await auditWrite({
          action: "set_task_no_submission",
          target: auditTarget,
          result: "error",
          detail: err instanceof Error ? err.message : String(err),
        }).catch(() => {});
        return fail(err);
      }
    },
  );

  // --- register_course （書き込み操作・ガードレール付き） ---
  server.tool(
    "register_course",
    "コースを受講登録する（履修登録・受講登録・enroll。search_courses で見つけたコースを登録）。" +
      "【書き込み操作・受講登録（UTOL上のデータ）に影響】confirm:true が無い場合はプレビューのみ。実行は監査ログに記録。可逆（unregister_course で解除可能）。",
    {
      idnumber: z.string().describe("登録するコースの idnumber（search_courses で取得）"),
      confirm: z.boolean().optional().describe("true で実際に登録を実行。省略時はプレビューのみ。"),
    },
    async ({ idnumber, confirm }, extra) => {
      try {
        assertToolAllowed("register_course", extra);
        // 対象コースページから登録フォーム（可能な場合のみ存在）を取得
        const html = await deps.client.getHtml(
          `${UTOL_PATHS.course}?idnumber=${encodeURIComponent(idnumber)}`,
        );
        const form = parseEnrollForm(html);
        if (!form) {
          throw new UtolError(
            "このコースは受講登録できません（既に受講登録済み、または登録不可のコースです）。",
          );
        }
        const preview = {
          action: "register_course",
          target: { idnumber, kougicd: form.kougicd, rishunen: form.rishunen },
          reversible: true,
          reversibleNote: "この操作は unregister_course で解除できますが、受講登録（UTOL上のデータ）に影響します。",
        };
        if (confirm !== true) {
          return ok({ preview: true, note: "実行するには confirm:true を指定してください。", ...preview });
        }
        // 応答が得られなくても変更済みの場合があるため、確認前に受講登録一覧のキャッシュを捨てる。
        await deps.client.enrollCourse(form).finally(() => deps.cache.invalidate("courses:timetable"));
        await assertEnrollmentState(deps, idnumber, true);
        await auditWrite({ action: "register_course", target: { idnumber }, result: "ok" });
        return ok({ done: true, ...preview });
      } catch (err) {
        await auditWrite({
          action: "register_course",
          target: { idnumber },
          result: "error",
          detail: err instanceof Error ? err.message : String(err),
        }).catch(() => {});
        return fail(err);
      }
    },
  );

  // --- unregister_course （書き込み操作・ガードレール付き） ---
  server.tool(
    "unregister_course",
    "コースの受講登録を解除する（履修取消・受講解除・登録削除・履修放棄・unenroll・drop）。" +
      "【書き込み操作・受講登録（UTOL上のデータ）に影響／要注意】confirm:true が無い場合はプレビューのみ。実行は監査ログに記録。",
    {
      idnumber: z.string().describe("解除するコースの idnumber"),
      confirm: z.boolean().optional().describe("true で実際に解除を実行。省略時はプレビューのみ。"),
    },
    async ({ idnumber, confirm }, extra) => {
      try {
        assertToolAllowed("unregister_course", extra);
        await assertEnrolled(deps, idnumber);
        const courses = await fetchCourses(deps);
        const target = courses.find((c) => c.idnumber === idnumber);
        const preview = {
          action: "unregister_course",
          target: { idnumber, name: target?.name ?? null },
          reversible: false,
          reversibleNote:
            "受講登録解除は提出物等のコースデータ喪失につながる可能性があります。再登録で戻せない場合があるため慎重に判断してください。",
        };
        if (confirm !== true) {
          return ok({ preview: true, note: "実行するには confirm:true を指定してください。", ...preview });
        }
        await deps.client.unenrollCourse(idnumber).finally(() => deps.cache.invalidate("courses:timetable"));
        await assertEnrollmentState(deps, idnumber, false);
        await auditWrite({ action: "unregister_course", target: { idnumber }, result: "ok" });
        return ok({ done: true, ...preview });
      } catch (err) {
        await auditWrite({
          action: "unregister_course",
          target: { idnumber },
          result: "error",
          detail: err instanceof Error ? err.message : String(err),
        }).catch(() => {});
        return fail(err);
      }
    },
  );

  // --- refresh_cache ---
  server.tool(
    "refresh_cache",
    "主要な一覧（受講登録コース・課題一覧）を再取得してキャッシュを更新する（最新化・再読み込み・reload・refresh・キャッシュクリア）。" +
      "list_courses と list_assignments のキャッシュを強制リフレッシュし、更新後の件数と時刻を返す。ログイン必須。",
    {},
    async (_args, extra) => {
      try {
        assertToolAllowed("refresh_cache", extra);
        const [courses, tasks] = await Promise.all([
          fetchCourses(deps, true),
          deps.cache.getOrFetch(
            "tasks:all",
            async () => parseTaskList(await deps.client.getHtml(UTOL_PATHS.task)),
            { force: true },
          ),
        ]);
        return ok({ courses: courses.length, tasks: tasks.length, refreshedAt: nowJstIso() });
      } catch (err) {
        return fail(err);
      }
    },
  );
}

/**
 * コース検索の実行。
 * 実エンドポイント: GET /course/search（form#courseSearchForm, method=get）。
 * 実フィールド名: kougiName(講義名)/teacherName(教員名)/freeWord(フリーワード)/
 *   nendo(年度)/yobiType(曜日)/jigenCd(時限)/termType(開講期) 等。
 *
 * 注意(spike): 最小パラメータでは結果が描画されないケースを確認済み。
 * フォームの必須パラメータ（term[]/section[] 等）を含める調整が必要な場合があるため、
 * 結果が空のときは renderHtml フォールバックも検討する。
 */
async function searchCourses(
  deps: ToolDeps,
  args: { keyword?: string; teacher?: string; year?: number },
) {
  // URL 直 GET では結果が描画されないため、実フォームを送信する。
  const html = await deps.client.searchCoursesHtml({
    freeWord: args.keyword,
    teacherName: args.teacher,
    nendo: args.year,
  });
  return parseSearchResults(html);
}

/**
 * get_assignment が開くパスを、そのコースの課題として list_assignments・get_course が返した url に限る。
 * UTOL には GET で状態が変わるページ（受講登録解除など）があるため、任意のパスは開かない。
 * 課題一覧を先に見るのは、直前の list_assignments のキャッシュで判定を済ませるため。
 */
async function assignmentPath(deps: ToolDeps, idnumber: string, url: string): Promise<string> {
  const path = toPath(url);
  const listed = (assignments: { url: string | null }[]) =>
    assignments.some((a) => a.url !== null && toPath(a.url) === path);
  const tasks = (await fetchTaskList(deps)).filter((t) => t.courseIdnumber === idnumber);
  if (listed(tasks) || listed((await fetchCourseDetail(deps, idnumber)).assignments)) return path;
  throw new AccessBoundaryError(
    `指定された url はコース ${idnumber} の課題として見つかりません。` +
      "list_assignments または get_course が返した、このコースの課題の url を渡してください。",
  );
}

/** 絶対 URL を UTOL のパス（+クエリ）へ変換する。 */
function toPath(urlOrPath: string): string {
  try {
    const u = new URL(urlOrPath);
    return u.pathname + u.search;
  } catch {
    return urlOrPath;
  }
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
};

function fileExt(fileName: string): string {
  return fileName.slice(fileName.lastIndexOf(".")).toLowerCase();
}

async function materialToContent(
  buffer: Buffer,
  fileName: string,
  bytes: number,
  mode: "text" | "image",
): Promise<CallToolResult> {
  const ext = fileExt(fileName);
  const meta = { fileName, bytes };

  if (IMAGE_EXTENSIONS.has(ext)) {
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(meta) },
        { type: "image" as const, data: buffer.toString("base64"), mimeType: IMAGE_MIME[ext]! },
      ],
    };
  }

  if (ext === ".pdf") {
    const { totalPages, pages, blocks } = await readPdf(buffer, mode);
    // 両モードとも 1 始まりの返却範囲を示す。
    const pageRange = pages > 0 ? { start: 1, end: pages } : null;
    return {
      content: [
        { type: "text", text: JSON.stringify({ ...meta, mode, totalPages, pages, pageRange }) },
        ...blocks,
      ],
    };
  }

  if ([".txt", ".csv", ".md", ".tex", ".html", ".htm"].includes(ext)) {
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(meta) },
        { type: "text" as const, text: buffer.toString("utf-8") },
      ],
    };
  }

  // テキスト抽出・画像化に対応しない形式（docx/xlsx/zip 等）は、
  // コンテキストへ載せず download_material でローカルへ落とすよう誘導する。
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          ...meta,
          note:
            `この形式（${ext || "不明"}）はテキスト抽出・画像化に対応していません。` +
            "download_material でファイルとしてダウンロードしてください。",
        }),
      },
    ],
  };
}
