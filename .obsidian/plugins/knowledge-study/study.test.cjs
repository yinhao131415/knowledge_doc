"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const {randomUUID} = require("node:crypto");

const pluginSource = fs.readFileSync(path.join(__dirname, "main.js"), "utf8");
function loadStudy(requestUrl) {
  const obsidian = {MarkdownRenderChild: class {}, Modal: class {}, Plugin: class {}, PluginSettingTab: class {}, Platform: {}, requestUrl};
  const context = {require: () => obsidian, module: {}, setTimeout, clearTimeout, crypto: {randomUUID}};
  return vm.runInNewContext(pluginSource +
    "\n;({validateBank, grade, studyPlan, makeAttempt, makeSession, scoreObjective, LocalAssessment, groupBySubject})", context);
}
const core = loadStudy();
const topics = core.validateBank(JSON.parse(fs.readFileSync(path.join(__dirname, "bank.json"), "utf8")));

function perfectAnswer(question) {
  if (question.type === "rubric") return question.sample;
  if (question.type === "text") return question.answers[0];
  return question.answer;
}

function submit(topic, kind, day, options, select = perfectAnswer, markRubrics = true) {
  const spec = core.makeSession(topic, kind, options);
  const answers = Object.fromEntries(spec.questions.map(question => [question.id, select(question)]));
  const attempt = core.makeAttempt(spec, answers);
  attempt.day = day;
  if (markRubrics) {
    for (const item of attempt.items) {
      if (attempt.marks[item.id] === null) attempt.marks[item.id] = {score: item.max, source: "manual"};
    }
  }
  return attempt;
}

test("each paper totals 100 and open questions stay pending until reviewed", () => {
  for (const topic of Object.values(topics)) {
    for (const kind of ["a", "b"]) {
      const attempt = submit(topic, kind, "2026-12-01", {}, perfectAnswer, false);
      const result = core.grade(attempt);
      assert.equal(result.max, 100);
      assert.equal(result.score + result.pending, 100);
      assert.ok(result.pending > 0);
      assert.equal(result.level, null);
      assert.equal(core.studyPlan(topic, [attempt], "2026-12-01").kind, "result");
    }
  }
});

test("formative grade checks dimensions and distinguishes exact equivalent answers", () => {
  const attempt = submit(topics.ps, "b", "2026-12-01");
  assert.equal(core.grade(attempt).level, "熟练表现");
  for (const item of attempt.items) if (item.dimension === "记忆") attempt.marks[item.id].score = 0;
  assert.equal(core.grade(attempt).score, 90);
  assert.equal(core.grade(attempt).level, "继续补学");
  const fraction = topics.rat.practice.find(question => question.answer === "-3/4");
  assert.equal(core.scoreObjective(fraction, "−０.７５"), 1);
  assert.equal(core.scoreObjective(fraction, "3 / -4"), 1);
  assert.equal(core.scoreObjective(fraction, "−3/0"), 0);
  assert.equal(core.scoreObjective(fraction, "(-3)/4"), 0);
  const contraction = topics.ps.a.find(question => question.answers?.includes("does not eat"));
  assert.equal(core.scoreObjective(contraction, "Doesn’t   eat"), 5);
  assert.equal(core.scoreObjective(contraction, "doesn't eats"), 0);
});

test("A paper recommends the lost knowledge point, then B after targeted practice", () => {
  const topic = topics.rat;
  const a = submit(topic, "a", "2026-12-01", {}, question => question.point === "M7-RAT-05" ? "" : perfectAnswer(question));
  const plan = core.studyPlan(topic, [a], "2026-12-01");
  assert.equal(plan.kind, "practice");
  assert.equal(plan.point, "M7-RAT-05");
  const practice = submit(topic, "practice", "2026-12-01", plan);
  assert.equal(core.studyPlan(topic, [a, practice], "2026-12-01").kind, "b");
});

test("Chinese papers cover all six lesson sections and offer independent review variants", () => {
  const topic = topics.rhe;
  const root = path.join(__dirname, "../../..");
  const lesson = fs.readFileSync(path.join(root, topic.lesson), "utf8");
  const paper = fs.readFileSync(path.join(root, topic.paper), "utf8");
  assert.match(paper, /```knowledge-study\nrhe\n```/);
  const points = Object.keys(topic.points);
  assert.equal(points.length, 6);
  for (const point of points) {
    assert.ok(lesson.includes("## " + point + " " + topic.points[point]));
    assert.equal(core.makeSession(topic, "practice", {point}).questions.length, 4);
    for (const kind of ["a", "b"]) assert.ok(topic[kind].some(question => question.point === point));
  }
  const firstPaperPrompts = new Set(topic.a.map(question => question.prompt));
  assert.ok(topic.b.every(question => !firstPaperPrompts.has(question.prompt)));
  assert.equal(topic.reviews.length, 4);
  for (const day of topic.reviews) {
    assert.equal(day.length, 2);
    assert.notEqual(day[0][0].prompt, day[1][0].prompt);
  }
});

test("B starts a spaced review sequence, including after overdue work", () => {
  const topic = topics.ps;
  const b = submit(topic, "b", "2026-12-31");
  const records = [b];
  assert.equal(core.studyPlan(topic, records, "2026-12-31").kind, "waiting");
  const days = ["2027-01-04", "2027-01-06", "2027-01-10", "2027-01-17"];
  for (const [step, date] of days.entries()) {
    const plan = core.studyPlan(topic, records, date);
    assert.equal(plan.kind, "review");
    assert.equal(plan.step, step);
    assert.equal(plan.due, step ? date : "2027-01-01");
    records.push(submit(topic, "review", date, plan));
    assert.equal(core.studyPlan(topic, records, date).kind, step < 3 ? "waiting" : "done");
  }
});

test("a failed review restarts after targeted practice with a different version", () => {
  const topic = topics.ps;
  const b = submit(topic, "b", "2026-12-01");
  const first = core.studyPlan(topic, [b], "2026-12-02");
  const review = submit(topic, "review", "2026-12-02", first, () => "wrong answer");
  const remediation = core.studyPlan(topic, [b, review], "2026-12-02");
  assert.equal(remediation.point, "E7-PS-02");
  const practice = submit(topic, "practice", "2026-12-04", remediation);
  const later = submit(topic, "practice", "2026-12-06", {point: "E7-PS-03"});
  const next = core.studyPlan(topic, [b, review, practice, later], "2026-12-06");
  assert.equal(next.kind, "review");
  assert.equal(next.due, "2026-12-05");
  assert.equal(next.cycle, practice.id);
  assert.equal(next.variant, 1);
});

test("AI marks accept only bounded rubric scores and surface a malformed response as pending", async () => {
  const subject = topics.rat.a.find(question => question.type === "rubric");
  const awards = {
    criterion_1: {evidence: "原点", points: 2},
    criterion_2: {evidence: "", points: 0},
    criterion_3: {evidence: "单位长度", points: 2},
  };
  const response = {awards, feedback: "写出了原点和单位长度，补上正方向。"};
  const local = new (loadStudy(async params => {
    assert.match(params.url, /^http:\/\/127\.0\.0\.1:11435\//);
    const request = JSON.parse(params.body);
    assert.equal(request.format.properties.awards.properties.criterion_1.properties.points.maximum, 2);
    return {json: {message: {content: JSON.stringify(response)}}};
  }).LocalAssessment)({});
  const mark = await local.score(11435, "qwen3:4b", subject, "原点、单位长度");
  assert.equal(mark.score, 4);
  assert.equal(mark.source, "ai");
  awards.criterion_1.points = 3;
  await assert.rejects(local.score(11435, "qwen3:4b", subject, "原点"), /评分格式无效/);
  awards.criterion_1.points = 2;
  await assert.rejects(local.score(11435, "qwen3:4b", subject, "原点"), /评分格式无效/);
});

test("home shows one card per subject with the final review first", () => {
  const groups = core.groupBySubject(Object.values(topics));
  const subjects = groups.map(group => group[0].subject);
  assert.equal(new Set(subjects).size, subjects.length);
  for (const group of groups) {
    assert.ok(group.every(topic => topic.subject === group[0].subject));
    assert.match(group[0].key, /final$/);
  }
});
