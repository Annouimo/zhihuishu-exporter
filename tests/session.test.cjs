const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../zhihuishu-exporter.user.js"), "utf8");
new vm.Script(source);
const start = source.indexOf("})(function createSession() {");
const end = source.indexOf("\n});\n    stage=", start);
assert.ok(start >= 0 && end > start, "session factory found");
const createSession = vm.runInNewContext("(" + source.slice(start + 3, end + 2) + ")");

const sheet = (ids) => ({
  questionCount: ids.length,
  partSheetVos: [{ sort: 1, questionSheetVos: ids.map((questionId, i) => ({ questionId, sort: i + 1 })) }]
});
const question = (id) => ({
  id, content: "Synthetic question " + id, questionTypeName: "单选题",
  optionVos: [{ sort: 2, content: "B", isCorrect: true }, { sort: 1, content: "A" }],
  result: "B", analysisVo: "Synthetic analysis"
});
const ids = Array.from({ length: 10 }, (_, i) => String(i + 1));

for (const endpoint of ["getExamSheetInfo", "getAnswerSheetInformation"]) {
  test(endpoint + ": unsubmitted, out-of-order responses, complete ordered export", () => {
    const session = createSession();
    session.accept("getExamQuestionInfo", question("1"));
    session.accept(endpoint, sheet(ids));
    session.accept("getExamTestUserInfo", { examType: 14, submitTime: null, isAllowShowDetail: 1, isLookAnswer: 1 });
    session.accept("task-detail-by-testId", { taskName: "Synthetic task" });
    for (const id of ids.slice(1).reverse()) session.accept("getExamQuestionInfo", question(id));
    session.accept("getExamQuestionInfo", question("999"));
    const s = session.snapshot();
    assert.equal(s.allowed, true);
    assert.equal(s.total, 10);
    assert.equal(s.items.length, 10);
    assert.equal(s.title, "Synthetic task");
    assert.ok(s.items.every((x, i) => x.number === i + 1 && x.question.content === "Synthetic question " + (i + 1)));
    assert.ok(s.items.every(x => x.question.options[0].content === "A"));
    assert.ok(s.items.every(x => !x.question.answer && !x.question.analysis && !x.question.options.some(o => o.correct)));
  });

  test(endpoint + ": answers follow visibility and index changes clear questions", () => {
    const session = createSession();
    session.accept(endpoint, sheet(["1"]));
    session.accept("getExamQuestionInfo", question("1"));
    session.accept("getExamTestUserInfo", { submitTime: "2026-01-01", isAllowShowDetail: 1, isLookAnswer: 1 });
    assert.equal(session.snapshot().items[0].question.answer, "B");
    assert.equal(session.snapshot().items[0].question.analysis, "Synthetic analysis");
    assert.equal(session.snapshot().items[0].question.options[1].correct, true);
    session.accept("getExamTestUserInfo", { submitTime: "2026-01-01", isAllowShowDetail: 1, isLookAnswer: 0 });
    assert.equal(session.snapshot().items[0].question.answer, "");
    assert.equal(session.snapshot().items[0].question.options[1].correct, false);
    session.accept(endpoint, sheet(["2"]));
    assert.equal(session.snapshot().items.length, 0);
    session.accept(endpoint, sheet(["2", "2"]));
    assert.equal(session.snapshot().allowed, false);
  });
}
