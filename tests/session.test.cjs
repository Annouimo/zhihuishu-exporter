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

const fullExam = () => ({
  examBase: {
    name: "Synthetic full exam",
    problemNum: 50,
    workExamParts: [35, 10, 5].map((count, part) => ({
      startSort: part+1, questionCount: count,
      questionDtos: Array.from({length: count}, (_, i) => ({
        id: null, eid: "synthetic-"+part+"-"+i, name: "Synthetic stem "+part+"/"+i,
        questionType: {name: ["单选题","多选题","判断题"][part]},
        questionOptions: Array.from({length: part===2?2:4}, (_, j) => ({
          content: j===0?'<img src="https://image.zhihuishu.com/example.png">':"Synthetic option "+j
        })), questionChildrens: null, result: "secret", comments: "private"
      }))
    })).reverse()
  }
});

test("doExam: full exam order, title, groups, all options and no answers", () => {
  const session = createSession();
  session.accept("doExam",fullExam());
  session.accept("getStuAnswerInfoNew",{"synthetic-0-0":{answer:"private submission"}});
  const s=session.snapshot();
  assert.equal(s.allowed,true);
  assert.equal(s.total,50);
  assert.equal(s.items.length,50);
  assert.equal(s.title,"Synthetic full exam");
  assert.equal(s.items[0].question.group,"第 1 部分 · 单选题");
  assert.equal(s.items[35].question.group,"第 2 部分 · 多选题");
  assert.equal(s.items[45].question.group,"第 3 部分 · 判断题");
  assert.equal(s.items[49].number,50);
  assert.equal(s.items[49].question.content,"Synthetic stem 2/4");
  assert.equal(s.items[0].question.options[0].content,'<img src="https://image.zhihuishu.com/example.png">');
  assert.ok(s.items.every(x=>!x.question.answer && !x.question.analysis && !x.question.options.some(o=>o.correct)));
  assert.ok(!JSON.stringify(s).includes("private"));
  assert.ok(!JSON.stringify(s).includes("secret"));
});

test("doExam: replacement and invalid payload clear the previous exam", () => {
  const session=createSession();
  session.accept("doExam",fullExam());
  const first=session.snapshot();
  const next=fullExam();
  next.examBase.name="Replacement";
  next.examBase.workExamParts[0].questionDtos[0].name="Replacement stem";
  session.accept("doExam",next);
  assert.ok(session.snapshot().revision>first.revision);
  assert.equal(session.snapshot().title,"Replacement");
  assert.equal(session.snapshot().items[45].question.content,"Replacement stem");
  for (const corrupt of [
    d=>d.examBase.problemNum++,
    d=>d.examBase.workExamParts[0].questionCount++,
    d=>d.examBase.workExamParts[0].questionDtos[0].eid=d.examBase.workExamParts[0].questionDtos[1].eid,
    d=>d.examBase.workExamParts[0].questionDtos[0].eid=null,
    d=>d.examBase.workExamParts[0].questionDtos[0].questionChildrens=[{}],
    d=>d.examBase.workExamParts[0].questionDtos[0].questionOptions=[{}]
  ]) {
    session.accept("doExam",fullExam());
    const invalid=fullExam();corrupt(invalid);
    session.accept("doExam",invalid);
    assert.equal(session.snapshot().allowed,false);
    assert.equal(session.snapshot().items.length,0);
  }
});

test("imageMime: identify raster signatures regardless of Content-Type", () => {
  const start=source.indexOf("  function imageMime(");
  const end=source.indexOf("  function downloadImage(",start);
  const mime=vm.runInNewContext("("+source.slice(start,end).trim()+")");
  for (const [hex,expected] of [
    ["89504e470d0a1a0a","image/png"],["ffd8ff","image/jpeg"],
    ["474946383961","image/gif"],["524946460000000057454250","image/webp"],
    ["3c737667","null"],["89504e47","null"],["","null"]
  ]) assert.equal(mime(Buffer.from(hex,"hex")),expected==="null"?null:expected);
});

test("new page: only its own full-exam endpoint is recognized", () => {
  const from=source.indexOf('  const examHost=');
  const to=source.indexOf('  let route=',from);
  const context={URL,location:new URL("https://onlineexamh5new.zhihuishu.com/stuExamWeb.html?test=synthetic")};
  const endpoint=vm.runInNewContext(source.slice(from,to)+"\nendpoint",context);
  const url="https://taurusexam-api.zhihuishu.com/taurusExam/gateway/t/v1/student/doExam";
  assert.equal(endpoint(url),"doExam");
  assert.equal(endpoint(url+"?a=b"),"doExam");
  assert.equal(endpoint(url.replace("https:","http:")),null);
  assert.equal(endpoint(url.replace("taurusexam-api","example")),null);
  assert.equal(endpoint(url.replace("doExam","getStuAnswerInfoNew")),null);
  assert.equal(endpoint(url.replace("/student/","/other/")),null);
  context.location=new URL("https://examloop.zhihuishu.com/exam/synthetic");
  assert.equal(endpoint(url),null);
  assert.equal(endpoint("https://studentexamtest.zhihuishu.com/getExamQuestionInfo"),"getExamQuestionInfo");
});

test("image download: generic MIME detected, retries once, caches requests and rejects other hosts", async () => {
  const calls=[];
  const png=new Blob([Buffer.from("89504e470d0a1a0a","hex")],{type:"text/plain"});
  const from=source.indexOf("  const imageHosts=");
  const to=source.indexOf("  const excludedTags=",from);
  const safeImage=vm.runInNewContext(source.slice(from,to)+"\nsafeImage",{
    URL,Blob,Uint8Array,location:new URL("https://onlineexamh5new.zhihuishu.com/stuExamWeb.html"),
    FileReader:class {async readAsDataURL(blob) {
      this.result="data:"+blob.type+";base64,"+Buffer.from(await blob.arrayBuffer()).toString("base64");
      this.onload();
    }},
    GM_xmlhttpRequest(options) {
      calls.push(options);
      if (options.url.endsWith("fail.png") || calls.length===1) return options.onerror();
      options.onload({status:200,response:png,finalUrl:options.url});
    }
  });
  const image="https://image.zhihuishu.com/test.png";
  const [first,second]=await Promise.all([safeImage(image),safeImage(image)]);
  assert.equal(first,"data:image/png;base64,iVBORw0KGgo=");
  assert.equal(second,first);
  assert.equal(calls.length,2);
  assert.equal(await safeImage("https://image.zhihuishu.com/fail.png"),null);
  assert.equal(calls.length,4);
  assert.equal(await safeImage("https://example.com/test.png"),null);
  assert.equal(await safeImage("https://user@image.zhihuishu.com/test.png"),null);
  assert.equal(calls.length,4);
  assert.ok(calls.every(o=>o.anonymous && o.method==="GET"));
});
