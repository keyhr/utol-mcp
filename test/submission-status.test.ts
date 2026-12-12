import { describe, expect, it } from "vitest";
import { parseAssignment } from "../src/parsers/assignment.js";
import { parseCourse } from "../src/parsers/course.js";
import { parseTaskList } from "../src/parsers/taskList.js";

describe("提出状況", () => {
  it("全科目一覧のステータスから非表示の並べ替え値を除く", () => {
    const row = (id: string, path: string, status: string) => `
      <div>
        <div class="tasklist-title"><a href="/lms/course/${path}=${id}">課題 ${id}</a></div>
        <div class="tasklist-status break">${status}<div class="contents-hidden status">3</div></div>
      </div>`;
    const html = [
      row("1", "examination/taketop?examinationId", "採点済"),
      row("2", "report/submission?reportId", '<a class="noSubmissionData" data-contentid="2">未提出</a>'),
      row("3", "report/submission?reportId", '<a class="noSubmissionData" data-contentid="3">提出不要</a>'),
      row("4", "report/submission?reportId", "確認中"),
      row("5", "report/submission?reportId", ""),
      row("6", "report/submission?reportId", '<a class="noSubmissionData" data-contentid="6">No Submission Required</a>'),
    ].join("");

    expect(parseTaskList(html)).toMatchObject([
      { id: "1", kind: "test", statusText: "採点済", submitted: true, noSubmission: false },
      { id: "2", contentsId: "2", statusText: "未提出", submitted: false, noSubmission: false },
      { id: "3", contentsId: "3", statusText: "提出不要", submitted: null, noSubmission: true },
      { id: "4", statusText: "確認中", submitted: null, noSubmission: null },
      { id: "5", statusText: null, submitted: null, noSubmission: null },
      { id: "6", contentsId: "6", statusText: "No Submission Required", submitted: null, noSubmission: true },
    ]);
  });

  it("講義別一覧では各課題行の提出状況を使う", () => {
    const html = `
      <div id="reportList">
        <div class="course-result-list sortReportBlock">
          <a class="course-view-report-name" href="/lms/course/report/submission?reportId=1">課題 A</a>
          <div class="course-view-report-status submitStatus"><label>期限内提出</label></div>
        </div>
        <div class="course-result-list sortReportBlock">
          <a class="course-view-report-name" href="/lms/course/report/submission?reportId=2">課題 B</a>
          <div class="course-view-report-status submitStatus"><a class="noSubmissionData"><em>未提出</em></a></div>
        </div>
      </div>`;

    expect(parseCourse(html, "sample-course").assignments).toMatchObject([
      { id: "1", statusText: "期限内提出", submitted: true, noSubmission: false },
      { id: "2", statusText: "未提出", submitted: false, noSubmission: false },
    ]);
  });

  it.each(["未解答", "Unanswered"])("講義別一覧のテストは解答状況 %s を未提出として扱う", (statusText) => {
    const html = `
      <div id="examinationList">
        <div class="course-result-list">
          <a href="/lms/course/examination/taketop?examinationId=7">小テスト</a>
          <div class="course-view-examination-status"><a>${statusText}</a></div>
        </div>
      </div>`;

    expect(parseCourse(html, "sample-course").assignments).toMatchObject([
      { id: "7", kind: "test", statusText, submitted: false, noSubmission: false },
    ]);
  });

  it.each([
    { label: "提出状況", statusText: "期限内提出", submitted: true, noSubmission: false },
    { label: "Submission status", statusText: "Not submitted", submitted: false, noSubmission: false },
    { label: "提出状況", statusText: "提出不要", submitted: null, noSubmission: true },
    { label: "提出状況", statusText: "確認中", submitted: null, noSubmission: null },
    { label: null, statusText: null, submitted: null, noSubmission: null },
  ])("課題詳細の提出状況を専用欄から読む（$statusText）", ({ label, ...expected }) => {
    const html = `
      <form id="reportSubmissionForm">
        <dl class="course-header-detail">
          <div class="contents-detail">
            <dt class="contents-header">内容</dt>
            <dd class="contents-input-area"><div class="ql-editor"><p>「提出済み」の例を確認する。</p></div></dd>
          </div>
        </dl>
        ${label ? `
          <div class="course-header-detail">
            <div class="contents-detail contents-vertical">
              <div class="contents-header">${label}</div>
              <div class="contents-input-area"><div><span>${expected.statusText}</span></div></div>
            </div>
          </div>` : ""}
        ${label !== "Submission status" ? `
          <div class="block-under-area-btn"><a class="course_on_report_submission notSubmit"></a></div>` : ""}
      </form>`;

    const [task] = parseTaskList(`
      <div><div class="tasklist-title"><a href="/report/submission?reportId=1">課題</a></div></div>`);
    expect(parseAssignment(html, task!)).toMatchObject({ ...expected, description: "「提出済み」の例を確認する。" });
  });
});
