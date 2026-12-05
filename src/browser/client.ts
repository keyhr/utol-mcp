import type { BrowserContext, Page } from "playwright";
import { minRequestIntervalMs, utolUrl, UTOL_ORIGIN, UTOL_PATHS } from "../config.js";
import { AccessBoundaryError, NotAuthenticatedError } from "../errors.js";
import { launchContext, establishSession } from "./session.js";
import { COURSE_ANNOUNCEMENT_ONCLICK } from "../parsers/course.js";
import { HEADER_ANNOUNCEMENT_LINK } from "../parsers/header.js";

/**
 * UTAS で取得を許可する URL のガードレール（シラバス参照フローのみ）。
 * これ以外の UTAS ページ（お知らせ KHW0001100 等）へはアクセスしない。
 */
const UTAS_SYLLABUS_HOST = "utas.adm.u-tokyo.ac.jp";
const UTAS_SYLLABUS_PATH = "/campusweb/campussquare.do";
const UTAS_SYLLABUS_FLOW = "SYW0001000-flow";

export function isAllowedUtasSyllabusUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.host !== UTAS_SYLLABUS_HOST) return false;
  if (u.pathname !== UTAS_SYLLABUS_PATH) return false;
  // シラバス参照フロー以外は不許可
  return u.searchParams.get("_flowId") === UTAS_SYLLABUS_FLOW;
}

/**
 * 認証済みセッションを再利用して UTOL から HTML を取得するクライアント。
 *
 * 設計方針:
 *  - 永続コンテキストを 1 つ保持し、全リクエストを直列化＋最小間隔でレート制限する
 *    （方針doc: 並列クロール・連続リクエストをしない）。
 *  - 期限切れ時 UTOL は SSO ログインページを HTTP 200 で返すため、
 *    全レスポンスを検査して未ログインを一元検出し NotAuthenticatedError を投げる
 *    （パーサに空データを渡さない／未ログイン HTML をキャッシュしない）。
 */
export class UtolClient {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;
  private authed = false;
  private pending = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * アイドル時にブラウザ（プロファイル）を解放するまでの待機時間(ms)。
   * これにより、複数の serve プロセスが同一プロファイルを長時間占有せず、競合を避ける。
   * 連続呼び出し中は保持したまま（＝バースト内はウォーム）。
   */
  private static readonly IDLE_CLOSE_MS = 15000;

  private async ensureContext(): Promise<BrowserContext> {
    if (!this.context) {
      this.context = await launchContext({ headless: true });
    }
    return this.context;
  }

  /** アイドル解放タイマーを（再）設定する。 */
  private armIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pending === 0) void this.close();
    }, UtolClient.IDLE_CLOSE_MS);
    // タイマーでプロセスの終了を妨げない
    this.idleTimer.unref?.();
  }

  /**
   * セッションを保証して認証済みのページを返す。未確立ならサイレント SSO を試みる。
   * 対話が必要な場合は establishSession が false を返し、NotAuthenticatedError を投げる。
   */
  private async ensureAuth(): Promise<Page> {
    if (this.authed && this.page) return this.page;
    const context = await this.ensureContext();
    if (!this.page) this.page = context.pages()[0] ?? (await context.newPage());
    const ok = await establishSession(this.page);
    if (!ok) throw new NotAuthenticatedError();
    this.authed = true;
    return this.page;
  }

  /** リクエストを直列化し、最小間隔を空けて実行する。 */
  private schedule<T>(task: () => Promise<T>): Promise<T> {
    this.pending++;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const run = this.chain.then(async () => {
      const wait = this.lastRequestAt + minRequestIntervalMs() - Date.now();
      if (wait > 0) await delay(wait);
      try {
        return await task();
      } finally {
        this.lastRequestAt = Date.now();
      }
    });
    // チェーンはエラーでも途切れさせない
    this.chain = run.catch(() => undefined);
    const done = () => {
      this.pending--;
      if (this.pending === 0) this.armIdleClose(); // アイドルになったらプロファイルを解放
    };
    run.then(done, done);
    return run;
  }

  /**
   * 認証済み GET で HTML を取得する。
   * リダイレクト先や本文がログインページなら NotAuthenticatedError。
   */
  async getHtml(path: string): Promise<string> {
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();
      const url = utolUrl(path);
      let res = await context.request.get(url);
      let body = await res.text();
      // セッションが途中で失効した場合、サイレント SSO で一度だけ再確立して再試行
      if (looksLikeLoginPage(res.url(), body)) {
        this.authed = false;
        await this.ensureAuth();
        res = await context.request.get(url);
        body = await res.text();
        if (looksLikeLoginPage(res.url(), body)) {
          throw new NotAuthenticatedError();
        }
      }
      if (!res.ok()) {
        throw new Error(`GET ${path} が失敗しました (HTTP ${res.status()})`);
      }
      return body;
    });
  }

  /**
   * JS レンダリングが必要なページ向けフォールバック。
   * ページ遷移後の DOM を返す。
   * waitFor を指定すると、そのセレクタが出現するまで最大 timeout ms 待機する。
   */
  async renderHtml(path: string, opts?: { waitFor?: string; timeout?: number }): Promise<string> {
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();
      if (!this.page) this.page = context.pages()[0] ?? (await context.newPage());
      await this.page.goto(utolUrl(path), { waitUntil: "domcontentloaded" });
      if (looksLikeLoginPage(this.page.url(), "")) {
        throw new NotAuthenticatedError();
      }
      if (opts?.waitFor) {
        await this.page
          .waitForSelector(opts.waitFor, { timeout: opts.timeout ?? 10000 })
          .catch(() => {});
      }
      return await this.page.content();
    });
  }

  /** 時間割と共通のヘッダー、またはコース内に掲載されたお知らせの本文を読む。 */
  async readAnnouncement(idnumber: string, contentId: string): Promise<{ title: string; body: string } | null> {
    return this.schedule(async () => {
      const page = await this.ensureAuth();
      const path = `${UTOL_PATHS.course}?idnumber=${encodeURIComponent(idnumber)}`;
      await page.goto(utolUrl(path), { waitUntil: "domcontentloaded" });
      if (looksLikeLoginPage(page.url(), "")) throw new NotAuthenticatedError();

      const requested = await page.locator("html").evaluate((root, { idnumber, contentId, headerLink, courseOnclick }) => {
        const course = root.querySelector("#courseTopForm input[name=idnumber]");
        if (course?.value !== idnumber) return false;

        // どちらの一覧も、指定コースとお知らせ ID の組で照合する。
        const inHeader = [...root.querySelectorAll(headerLink)].some((link) =>
          link.getAttribute("data1") === contentId && link.getAttribute("data2") === idnumber,
        );
        const courseLinks = root.querySelectorAll("#informationList .course-result-list a.course-view-information-name");
        const inCourse = [...courseLinks]
          .some((link) => (link.getAttribute("onclick") ?? "").match(courseOnclick)?.[1] === contentId);
        if (!inHeader && !inCourse) return false;

        // コーストップの詳細 GET は一覧の行を参照せず、フォームと ID で本文を取得する。
        const site = globalThis as typeof globalThis & { InfoDetailCourseTop(event: Event, id: string): void };
        site.InfoDetailCourseTop(new Event("click", { cancelable: true }), contentId);
        return true;
      }, { idnumber, contentId, headerLink: HEADER_ANNOUNCEMENT_LINK, courseOnclick: COURSE_ANNOUNCEMENT_ONCLICK });
      if (!requested) return null;
      const detail = page.locator("#info_preview_coursetop");
      const body = await detail.locator("#topInofrmationDetailParts .ql-editor").innerText({ timeout: 10000 });
      const title = await detail.locator("#osiraseTitle").innerText({ timeout: 10000 });
      return { title: title.trim(), body: body.trim() };
    });
  }

  /**
   * コース検索フォームを送信して結果ページの HTML を返す。
   *
   * 検索はフォームの多数のデフォルトフィールドを含む必要があり、URL 直 GET では
   * 結果が描画されない。実フォーム #courseSearchForm を送信して再現する。
   */
  async searchCoursesHtml(criteria: {
    freeWord?: string;
    teacherName?: string;
    kougiName?: string;
    nendo?: number;
  }): Promise<string> {
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();
      if (!this.page) this.page = context.pages()[0] ?? (await context.newPage());
      const page = this.page;
      await page.goto(utolUrl("/course/search"), { waitUntil: "domcontentloaded", timeout: 60000 });
      if (looksLikeLoginPage(page.url(), "")) throw new NotAuthenticatedError();

      const fill = async (name: string, value?: string) => {
        if (value === undefined || value === "") return;
        await page.fill(`input[name=${name}]`, value).catch(() => {});
      };
      await fill("freeWord", criteria.freeWord);
      await fill("teacherName", criteria.teacherName);
      await fill("kougiName", criteria.kougiName);
      if (criteria.nendo) {
        await page.selectOption("select[name=nendo]", String(criteria.nendo)).catch(() => {});
      }

      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {}),
        page.$eval("#courseSearchForm", (f) => (f as unknown as { submit: () => void }).submit()),
      ]);
      await page.waitForTimeout(800);
      return await page.content();
    });
  }

  /**
   * ガードレール付きで UTAS のシラバスページを取得する。
   * シラバス参照フロー（_flowId=SYW0001000-flow）以外の UTAS URL は拒否する。
   * UTAS へはサイレント SSO で入る（対話が必要なら NotAuthenticatedError）。
   */
  async getSyllabusHtml(utasUrl: string): Promise<string> {
    if (!isAllowedUtasSyllabusUrl(utasUrl)) {
      throw new AccessBoundaryError(
        "許可されていない URL です。UTAS のシラバス参照ページのみ取得できます。",
      );
    }
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();
      if (!this.page) this.page = context.pages()[0] ?? (await context.newPage());
      const page = this.page;
      await page.goto(utasUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      // UTAS へのサイレント SSO 収束を待つ
      const start = Date.now();
      while (Date.now() - start < 30000) {
        const u = page.url();
        if (u.startsWith("https://utas.adm.u-tokyo.ac.jp") && !/login|saml/i.test(u)) break;
        if (!u.startsWith("https://utas.adm.u-tokyo.ac.jp")) {
          const needs = await page
            .$("input[type=password], input[name=loginfmt], #i0116")
            .catch(() => null);
          if (needs) throw new NotAuthenticatedError();
        }
        await page.waitForTimeout(500);
      }
      if (!page.url().startsWith("https://utas.adm.u-tokyo.ac.jp")) {
        throw new NotAuthenticatedError();
      }
      return await page.content();
    });
  }

  /**
   * 教材ファイルを取得し、指定パスへ保存する（単一・オンデマンド）。
   * 実 UTOL の 2 段階 GET を再現する:
   *   1) GET /lms/course/make/tempfile?fileName&objectName&id=resourceId&idnumber → 一時 fileId
   *   2) GET /lms/course/material/setfiledown/<fileName>?fileName&fileId&resourceId&contentId&endDate → 本体
   */
  async downloadMaterial(m: {
    idnumber: string;
    fileName: string;
    objectName: string;
    resourceId: string;
    contentId: string;
    endDate?: string | null;
  }): Promise<{ bytes: number; buffer: Buffer }> {
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();

      // 1) 一時 fileId を取得
      const tempParams = new URLSearchParams({
        fileName: m.fileName,
        objectName: m.objectName,
        id: m.resourceId,
        idnumber: m.idnumber,
      });
      const tempRes = await context.request.get(utolUrl(`/lms/course/make/tempfile?${tempParams}`));
      const tempBody = await tempRes.text();
      if (looksLikeLoginPage(tempRes.url(), tempBody)) throw new NotAuthenticatedError();
      if (!tempRes.ok()) throw new Error(`一時ファイル準備に失敗 (HTTP ${tempRes.status()})`);
      const fileId = tempBody.trim();

      // 複合操作内の連続リクエストにも最小間隔を空ける（schedule の間隔は操作単位のため）。
      await delay(minRequestIntervalMs());

      // 2) 本体を取得（フォーム #materialsSetDownFileForm の全フィールドを再現）
      const dlParams = new URLSearchParams({
        fileName: m.fileName,
        fileId,
        idnumber: m.idnumber,
        resourceId: m.resourceId,
        screen: "1",
        contentId: m.contentId,
        endDate: m.endDate ?? "",
      });
      const dlPath = `/lms/course/material/setfiledown/${encodeURIComponent(m.fileName)}?${dlParams}`;
      const res = await context.request.get(utolUrl(dlPath));
      const contentType = res.headers()["content-type"] ?? "";
      if (contentType.includes("text/html")) {
        const body = await res.text();
        if (looksLikeLoginPage(res.url(), body)) throw new NotAuthenticatedError();
      }
      if (!res.ok()) throw new Error(`ダウンロードに失敗しました (HTTP ${res.status()})`);
      const buffer = await res.body();
      return { bytes: buffer.byteLength, buffer };
    });
  }

  /** 課題一覧の絞り込みフォームで、対象コースの「提出不要」を含む一覧を取得する。 */
  async getTaskListForCourse(idnumber: string, csrf: string): Promise<string> {
    return this.postTaskList(UTOL_PATHS.task, idnumber, csrf);
  }

  /** 課題の「提出不要」を切り替え、同じ絞り込み条件で変更後の一覧を取得する。 */
  async changeTaskNoSubmission(params: {
    idnumber: string;
    contentsType: string;
    contentsId: string;
    noSubmission: boolean;
    csrf: string;
  }): Promise<string> {
    return this.postTaskList(`${UTOL_PATHS.task}/changeNoSubmission`, params.idnumber, params.csrf, {
      idnumber: params.idnumber,
      contentsType: params.contentsType,
      contentsId: params.contentsId,
      noSubmissionFlag: params.noSubmission ? "1" : "0",
    });
  }

  private async postTaskList(
    path: string,
    idnumber: string,
    csrf: string,
    change: Record<string, string> = {},
  ): Promise<string> {
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();
      const form = new FormData();
      for (const [name, value] of Object.entries({
        _csrf: csrf,
        idnumber: "",
        contentsType: "",
        contentsId: "",
        noSubmissionFlag: "",
        selectedIdnumber: idnumber,
        selectedContentType: "ALL",
        ...change,
      })) {
        form.set(name, value);
      }
      // 画面のチェックボックスと同様に同名フィールドを送る。NOSUBMIT は既定で非表示。
      for (const status of ["UNSUBMIT", "SUBMIT", "SCORE", "COMMENT", "NOSUBMIT"]) {
        form.append("selectedSubmitStatus", status);
      }
      const res = await context.request.post(utolUrl(path), {
        form,
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      const body = await res.text();
      if (looksLikeLoginPage(res.url(), body)) throw new NotAuthenticatedError();
      if (!res.ok()) throw new Error(`POST ${path} が失敗しました (HTTP ${res.status()})`);
      return body;
    });
  }

  /**
   * 受講登録する（POST /lms/coursetop/enrollpaticipant）。
   * 登録可能なコースページから取得したフォーム値が必要。
   */
  async enrollCourse(f: {
    csrf: string;
    idnumber: string;
    rishunen: string;
    kougicd: string;
    kikancd: string;
  }): Promise<void> {
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();
      const res = await context.request.post(utolUrl("/lms/coursetop/enrollpaticipant"), {
        form: {
          _csrf: f.csrf,
          idnumber: f.idnumber,
          rishunen: f.rishunen,
          kougicd: f.kougicd,
          kikancd: f.kikancd,
        },
      });
      const body = await res.text();
      if (looksLikeLoginPage(res.url(), body)) throw new NotAuthenticatedError();
      if (!res.ok()) throw new Error(`受講登録に失敗しました (HTTP ${res.status()})`);
    });
  }

  /**
   * 受講登録を解除する（GET /lms/course/alldelete/<idnumber>）。
   */
  async unenrollCourse(idnumber: string): Promise<void> {
    return this.schedule(async () => {
      await this.ensureAuth();
      const context = await this.ensureContext();
      const res = await context.request.get(
        utolUrl(`/lms/course/alldelete/${encodeURIComponent(idnumber)}`),
      );
      const body = await res.text();
      if (looksLikeLoginPage(res.url(), body)) throw new NotAuthenticatedError();
      if (!res.ok()) throw new Error(`受講登録解除に失敗しました (HTTP ${res.status()})`);
    });
  }

  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.context) {
      const ctx = this.context;
      this.context = null;
      this.page = null;
      this.authed = false; // 次回はコンテキスト再作成＋サイレント SSO 再確立
      await ctx.close().catch(() => {});
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * レスポンスがログイン／SSO ページかどうかを判定する。
 * UTOL は期限切れ時に SSO へリダイレクトし HTTP 200 を返しうるため、
 * URL と本文の両面で検査する。
 */
export function looksLikeLoginPage(finalUrl: string, html: string): boolean {
  // origin を外れている（IdP/SSO へ飛んだ）
  if (finalUrl && !finalUrl.startsWith(UTOL_ORIGIN)) return true;
  // UTOL 内のログインパス
  if (/\/login\b|\/saml\b/.test(finalUrl)) return true;
  // 本文中の典型マーカー
  if (html) {
    if (/UTokyo Account/i.test(html) && /(?:password|パスワード)/i.test(html)) return true;
    if (/shibboleth|SAMLRequest|idp\.he\.u-tokyo/i.test(html)) return true;
  }
  return false;
}
