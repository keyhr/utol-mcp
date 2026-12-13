import type { AssignmentDetail, AssignmentSummary, Material } from "../schemas/index.js";
import { normalizeJstDateTime } from "../util/datetime.js";
import { absoluteUrl, cleanText, load, parseSubmissionStatus } from "./util.js";

/**
 * 一覧で照合した課題に、詳細画面の案内文・期間・添付・提出状況を加える。
 * テストとアンケートは設問のエディタを除き、案内欄だけを読む。
 */
export function parseAssignment(html: string, summary: AssignmentSummary): AssignmentDetail {
  const $ = load(html);

  // レポートは dt / dd、テストとアンケートは div の見出しと値が対になっている。
  const fields = new Map<string, ReturnType<typeof $>>();
  const header = $(
    "dl.course-header-detail, #examinationTakeForm .contents-list, #surveysTakeForm .course-header-detail",
  ).first();
  header.find(".contents-detail").each((_, el) => {
    const $row = $(el);
    const label = cleanText($row.children("dt, .contents-header").first().text());
    if (label && !fields.has(label)) fields.set(label, $row.children("dd, .contents-input-area").first());
  });

  const title = fields.get("タイトル") ?? fields.get("アンケート名");
  const body = fields.get("テスト内容") ?? fields.get("アンケート内容") ?? fields.get("内容");
  const period = fields.get("提出期間") ?? fields.get("解答期間") ?? fields.get("回答期間");
  // テストの区切り記号は CSS で表示され、HTML には空の span だけがある。
  period?.find(".contents-time-to").text("～");
  const [openRaw, dueRaw] = splitPeriod(cleanText(period?.text()));

  // 添付ファイル
  const attachments: Material[] = [];
  fields.get("添付ファイル")?.find("a[href]").each((_, el) => {
    const $el = $(el);
    const href = $el.attr("href") ?? "";
    const t = cleanText($el.text());
    if (!t) return;
    attachments.push({
      title: t,
      resourceId: param(href, "resourceId"),
      contentId: param(href, "contentId"),
      fileId: param(href, "fileId"),
      fileName: param(href, "fileName"),
      objectName: null,
      openEndDate: null,
      downloadUrl: absoluteUrl(href),
      updatedAt: null,
    });
  });

  // 未提出のレポートなど、詳細に提出状況欄がない場合は一覧の状態を保つ。
  const $status = $("#reportSubmissionForm div.course-header-detail > .contents-detail")
    .filter((_, el) =>
      /^(提出状況|submission status)$/i.test(cleanText($(el).children(".contents-header").text())),
    )
    .first()
    .children(".contents-input-area");

  const statusText = cleanText($status.text());

  return {
    ...summary,
    courseName: cleanText($("h1.course-title-txt").first().text()) || summary.courseName,
    title: cleanText(title?.text()) || summary.title,
    dueAt: normalizeJstDateTime(dueRaw) ?? summary.dueAt,
    openAt: normalizeJstDateTime(openRaw),
    ...(statusText ? parseSubmissionStatus(statusText) : {}),
    description: body ? extractQuillText(body) || cleanText(body.text()) || null : null,
    attachments,
  };
}

/** Quill エディタ内のテキストをブロック要素ごとに改行して抽出する。 */
function extractQuillText($dd: ReturnType<ReturnType<typeof load>>): string | null {
  const $editor = $dd.find(".ql-editor");
  if ($editor.length === 0) return null;
  const html = $editor.html() ?? "";
  const text = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|ol|ul|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text || null;
}

/** "2026/06/25 13:10 ～ 2026/07/17 17:00" → [open, due] */
function splitPeriod(text: string): [string | null, string | null] {
  const m = text.match(/^(.*?)\s*[～~〜]\s*(.*)$/);
  if (m) return [m[1]!.trim() || null, m[2]!.trim() || null];
  return [null, text || null];
}

function param(href: string, key: string): string | null {
  const m = href.match(new RegExp(`${key}=([^&"'\\s]+)`));
  if (!m || !m[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}
