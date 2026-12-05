import * as cheerio from "cheerio";
import { UTOL_ORIGIN } from "../config.js";
import type { AssignmentSummary } from "../schemas/index.js";

export type CheerioRoot = cheerio.CheerioAPI;

export function load(html: string): CheerioRoot {
  return cheerio.load(html);
}

/** href/文字列から idnumber を抽出する。 */
export function extractIdnumber(value: string | undefined | null): string | null {
  if (!value) return null;
  const m = value.match(/idnumber=([^&"'\s]+)/);
  if (!m || !m[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

/** 相対 URL を UTOL の絶対 URL に整える。 */
export function absoluteUrl(href: string | undefined | null): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("javascript:")) return null;
  if (trimmed.startsWith("http")) return trimmed;
  return `${UTOL_ORIGIN}${trimmed.startsWith("/") ? "" : "/"}${trimmed}`;
}

/** 空白を正規化したテキスト。 */
export function cleanText(value: string | undefined | null): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** 画面の提出状況欄の表示を保持し、状態の文言が一致した場合だけ判定する。 */
export function parseSubmissionStatus(
  text: string,
): Pick<AssignmentSummary, "statusText" | "submitted" | "noSubmission"> {
  const statusText = cleanText(text);
  if (/^(提出不要|no submission required)$/i.test(statusText)) return { statusText, submitted: null, noSubmission: true };
  if (/^(期限[内外]提出|採点済み?|提出済み?|回答済み?|提出完了|受付完了|submitted)$/i.test(statusText)) {
    return { statusText, submitted: true, noSubmission: false };
  }
  if (/^(未提出|未回答|未解答|not submitted|unanswered)$/i.test(statusText)) {
    return { statusText, submitted: false, noSubmission: false };
  }
  return { statusText: statusText || null, submitted: null, noSubmission: null };
}

/** 教員名の文字列を分割する（「, 」「／」「、」区切りを許容）。 */
export function splitTeachers(value: string | undefined | null): string[] {
  const text = cleanText(value);
  if (!text) return [];
  return text
    .split(/[,、／\/]|\s{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);
}
