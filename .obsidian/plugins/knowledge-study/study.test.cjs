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
    "\n;({validateBank, grade, studyPlan, makeAttempt, makeSession, scoreObjective, LocalAssessment, groupBySubject, diagnosticEvidence, diagnosticGroups, quickSummary, quickLayers, sessionLabel, thinkingSuggestions, lessonLink, diagnosticPlan, mathUnits, targetedMathSession})", context);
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
  for (const topic of Object.values(topics).filter(topic => topic.mode !== "diagnostic")) {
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
  const fraction = topics.rat.questions["M7-RAT-05-P07"];
  assert.equal(fraction.answer, "3/4");
  assert.equal(core.scoreObjective(fraction, "０.７５"), fraction.max);
  assert.equal(core.scoreObjective(fraction, "-3 / -4"), fraction.max);
  assert.equal(core.scoreObjective(fraction, "3/0"), 0);
  assert.equal(core.scoreObjective(fraction, "(3)/4"), 0);
  const contraction = topics.ps.a.find(question => question.answers?.includes("does not eat"));
  assert.equal(core.scoreObjective(contraction, "Doesn’t   eat"), 5);
  assert.equal(core.scoreObjective(contraction, "doesn't eats"), 0);
});

test("A paper recommends the lost knowledge point, then B after targeted practice", () => {
  const topic = topics.m7final;
  const lost = topic.a.at(-1).point;
  const a = submit(topic, "a", "2026-12-01", {}, question => question.point === lost ? "" : perfectAnswer(question));
  const plan = core.studyPlan(topic, [a], "2026-12-01");
  assert.equal(plan.kind, "practice");
  assert.equal(plan.point, lost);
  const practice = submit(topic, "practice", "2026-12-01", plan);
  assert.equal(core.studyPlan(topic, [a, practice], "2026-12-01").kind, "b");
});

test("rational lesson hides point ids but plugin links still reach each section", () => {
  const topic = topics.rat;
  const lesson = fs.readFileSync(path.join(__dirname, "../../..", topic.lesson), "utf8");
  assert.doesNotMatch(lesson.replace(/<!--[\s\S]*?-->/g, "").replace(/\]\([^)]*\)/g, "]"), /M7-RAT-/, "讲义正文仍显示题号");
  for (const point of Object.keys(topic.points)) {
    assert.ok(lesson.includes("## " + topic.points[point] + "\n<!-- " + point + " -->"), "讲义缺少章节 " + point);
    assert.equal(core.lessonLink(topic, point), topic.lesson + "#" + topic.points[point]);
  }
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
  const subject = {id: "fixture-axis", prompt: "写出数轴的三个要素。", max: 6, type: "rubric", sample: "原点、正方向、单位长度。",
    criteria: [{max: 2, label: "写出原点"}, {max: 2, label: "写出正方向"}, {max: 2, label: "写出单位长度"}]};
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

test("rational topic uses only the multidimensional diagnostic, without old papers or review rounds", () => {
  const topic = topics.rat;
  assert.equal(topic.mode, "diagnostic");
  assert.deepEqual([topic.a.length, topic.b.length, topic.reviews.length], [0, 0, 0]);
  assert.ok(topic.practice.every(question => question.diagnostic || question.training || question.comprehensive), "仍有旧专项练习题");
  assert.equal(core.diagnosticPlan(topic, []).kind, "start");
  const open = core.makeAttempt(core.makeSession(topic, "diagnostic", {unit: "03b", side: "A", dim: "D6"}), {"M7-RAT-03b-D6-A": "a=-8"});
  assert.equal(core.diagnosticPlan(topic, [open]).kind, "result");
  open.marks["M7-RAT-03b-D6-A"] = {score: 2, source: "manual"};
  assert.equal(core.diagnosticPlan(topic, [open]).kind, "continue");
  assert.match(pluginSource, /renderDiagnosticSection\(block, other, otherPlan\)/, "有理数应放在数学卡片内");
});

// ---------- V2 多维诊断 ----------

const ROOT = path.join(__dirname, "../../..");
const diagnostic = topics.rat.practice.filter(question => question.diagnostic);
const cellKey = question => question.unit + "/" + question.dimensionV2;
function cells() {
  const map = new Map();
  for (const question of diagnostic) {
    const cell = map.get(cellKey(question)) ?? {};
    assert.equal(cell[question.side], undefined, "重复题位 " + question.id);
    cell[question.side] = question;
    map.set(cellKey(question), cell);
  }
  return map;
}
function diagnosticAttempt(options, answers = {}, day = "2026-12-05") {
  const attempt = core.makeAttempt(core.makeSession(topics.rat, "diagnostic", options), answers);
  attempt.day = day;
  return attempt;
}
const plain = value => JSON.parse(JSON.stringify(value));
const evidence = attempt => Object.fromEntries(core.diagnosticEvidence(attempt).map(entry => [entry.dimension, entry.status]));

test("V2 diagnostic bank pairs every cell with one A diagnosis and one unseen B retest", () => {
  const units = topics.rat.diagnosticUnits;
  assert.equal(Object.keys(units).length, 17);
  const map = cells();
  assert.equal(map.size, 98, "90个必要格＋8个进阶（选做）格");
  assert.equal(diagnostic.length, 196);
  for (const [key, cell] of map) {
    assert.ok(cell.A && cell.B, "题位缺少 A 或 B：" + key);
    assert.notEqual(cell.A.prompt, cell.B.prompt, "复测与诊断题面相同：" + key);
    assert.notEqual(cell.A.sample ?? JSON.stringify(cell.A.answer), cell.B.sample ?? JSON.stringify(cell.B.answer),
      "诊断题参考答案与复测相同，会提前泄露复测答案：" + key);
  }
  for (const question of diagnostic) {
    assert.ok(units[question.unit], "未登记单元 " + question.unit);
    assert.match(question.dimensionV2, /^D[1-8]$/);
    assert.match(question.side, /^[AB]$/);
    assert.equal(question.id, "M7-RAT-" + question.unit + "-" + question.dimensionV2 + "-" + question.side);
    assert.equal(question.point, "M7-RAT-" + question.unit.slice(0, 2));
    for (const field of ["level", "difficulty", "focus"]) assert.ok(question[field], question.id + " 缺少 " + field);
    if (question.type === "rubric") assert.ok(question.criteria.length && question.sample, question.id + " 缺少评分要点");
  }
});

test("diagnostic reference answers never reveal the other side", () => {
  for (const cell of cells().values()) {
    const reference = cell.A.sample ?? "";
    const retest = cell.B.sample ?? "";
    assert.doesNotMatch(reference, /(^|[；;，,。\s])(R|B)[\s:：同]/, cell.A.id + " 的参考答案混入了复测内容");
    if (retest.length > 6) assert.ok(!reference.includes(retest), cell.A.id + " 的参考答案包含复测答案");
  }
});

test("rational matrix section 6 and the plugin bank describe the same cells", () => {
  const matrix = fs.readFileSync(path.join(ROOT, "七年级上/数学/有理数/有理数-评测矩阵.md"), "utf8");
  const section = matrix.slice(matrix.indexOf("## 6."), matrix.indexOf("## 7."));
  const documented = new Set();
  for (const line of section.split("\n")) {
    const columns = line.split("|").slice(1, -1).map(text => text.trim());
    const unit = /^(\d{2}[a-c]) /.exec(columns[0] ?? "")?.[1];
    if (!unit || columns.length !== 9) continue;
    columns.slice(1).forEach((text, index) => { if (text !== "—") documented.add(unit + "/D" + (index + 1)); });
  }
  assert.deepEqual([...documented].sort(), [...cells().keys()].sort());
  for (const id of new Set(matrix.match(/M7-RAT-\d{2}[a-c]-D[1-8]-[AB]/g))) assert.ok(topics.rat.questions[id], "矩阵引用了题库中不存在的题号 " + id);
  const answers = fs.readFileSync(path.join(ROOT, "七年级上/答案/数学/有理数-试点评测答案.md"), "utf8");
  for (const unit of Object.keys(topics.rat.diagnosticUnits)) assert.match(answers, new RegExp("^### " + unit + " ", "m"), "答案缺少单元 " + unit);
});

test("diagnostic sessions select by unit, side and dimension without mixing A and B", () => {
  const core6 = core.makeSession(topics.rat, "diagnostic", {unit: "03b", side: "A"});
  assert.equal(core6.dim, "core");
  assert.deepEqual(plain(core6.questions.map(question => question.dimensionV2)), ["D1", "D2", "D3", "D4", "D5", "D6"].filter(d => cells().has("03b/" + d)));
  assert.ok(core6.questions.every(question => question.side === "A"));
  const retest = core.makeSession(topics.rat, "diagnostic", {unit: "03b", side: "B", dim: "D6"});
  assert.deepEqual(plain(retest.questions.map(question => question.id)), ["M7-RAT-03b-D6-B"]);
  const optional = core.makeSession(topics.rat, "diagnostic", {unit: "03b", side: "A", dim: "D7"});
  assert.deepEqual(plain(optional.questions.map(question => question.id)), ["M7-RAT-03b-D7-A"]);
  assert.equal(core.makeSession(topics.rat, "diagnostic", {unit: "01a", side: "A", dim: "D8"}).questions.length, 0);
  assert.notEqual(core6.key, core.makeSession(topics.rat, "diagnostic", {unit: "03b", side: "B"}).key);
  const ordinary = core.makeSession(topics.rat, "practice", {point: "M7-RAT-03", stage: "all"});
  assert.ok(ordinary.questions.length && ordinary.questions.every(question => question.training && !question.diagnostic), "分层训练混入了诊断题");
});

test("diagnostic objective answers score automatically, open answers wait for review", () => {
  const recorded = diagnosticAttempt({unit: "01a", side: "A", dim: "D3"}, {"M7-RAT-01a-D3-A": "−9 米"});
  assert.deepEqual(plain(recorded.marks["M7-RAT-01a-D3-A"]), {score: 1, source: "rule"});
  const both = diagnosticAttempt({unit: "03c", side: "A", dim: "D3"}, {"M7-RAT-03c-D3-A": JSON.stringify(["3", "−3"])});
  assert.equal(both.marks["M7-RAT-03c-D3-A"].score, topics.rat.questions["M7-RAT-03c-D3-A"].max);
  const one = diagnosticAttempt({unit: "03c", side: "A", dim: "D3"}, {"M7-RAT-03c-D3-A": JSON.stringify(["3"])});
  assert.equal(one.marks["M7-RAT-03c-D3-A"].score, 0, "漏解不能得分");
  const open = diagnosticAttempt({unit: "03b", side: "A", dim: "D6"}, {"M7-RAT-03b-D6-A": "a=-8"});
  assert.equal(open.marks["M7-RAT-03b-D6-A"], null);
  const result = core.grade(open);
  assert.equal(result.level, null, "诊断不给卷面等级");
  assert.deepEqual(plain(result.dimensions), {}, "诊断不进入六维卷面评分");
  assert.ok(result.pending > 0);
});

test("evidence report distinguishes untested, blank, pending, passed, partial and failed", () => {
  const blank = diagnosticAttempt({unit: "03b", side: "A"});
  const status = evidence(blank);
  assert.equal(status.D1, "未作答");
  assert.equal(status.D7, "未测", "核心诊断不包含 D7");
  assert.equal(status.D8, "未测");

  const pending = diagnosticAttempt({unit: "03b", side: "A", dim: "D6"}, {"M7-RAT-03b-D6-A": "a=-8"});
  assert.equal(evidence(pending).D6, "待核对");
  assert.equal(evidence(pending).D1, "未测", "没出的维度是未测，不是需补学");
  pending.marks["M7-RAT-03b-D6-A"] = {score: topics.rat.questions["M7-RAT-03b-D6-A"].max, source: "manual"};
  assert.equal(evidence(pending).D6, "本次通过");

  const wrong = diagnosticAttempt({unit: "01a", side: "A", dim: "D3"}, {"M7-RAT-01a-D3-A": "9"});
  assert.equal(evidence(wrong).D3, "需补学");

  const multi = topics.rat.practice.find(question => question.diagnostic && question.type === "rubric" && question.max > 1);
  const partial = diagnosticAttempt({unit: multi.unit, side: multi.side, dim: multi.dimensionV2}, {[multi.id]: "只答了一半"});
  partial.marks[multi.id] = {score: 1, source: "manual"};
  assert.equal(evidence(partial)[multi.dimensionV2], "部分证据");
});

test("students can open the V2 diagnostic from the rational assessment page", () => {
  const page = fs.readFileSync(path.join(ROOT, "七年级上/数学/有理数/有理数-专项测评.md"), "utf8");
  assert.match(page, /```knowledge-study\nrat-diagnostic\n```/);
  assert.match(pluginSource, /key === "rat-diagnostic"/);
});

test("absolute-value rubrics score the result and the reason separately", () => {
  const generic = /完整、正确体现本题要求的所有关键结果及理由/;
  for (const question of diagnostic.filter(q => (q.unit === "03b" || q.unit === "03c") && q.type === "rubric")) {
    assert.ok(question.criteria.every(c => !generic.test(c.label)), question.id + " 仍把结果和理由合成一项");
    assert.ok(question.criteria.every(c => !/判断及/.test(c.label)), question.id + " 仍把判断和理由合成一项");
  }
  for (const id of ["M7-RAT-03b-D4-A", "M7-RAT-03b-D4-B"]) {
    const labels = topics.rat.questions[id].criteria.map(c => c.label);
    assert.equal(labels.filter(label => label.includes("判断")).length, 3);
    assert.equal(labels.filter(label => /反例|理由/.test(label)).length, 3);
  }
  // 三个判断全对但没写理由：应是部分证据，而不是需补学。
  const question = topics.rat.questions["M7-RAT-03b-D4-A"];
  const attempt = diagnosticAttempt({unit: "03b", side: "A", dim: "D4"}, {[question.id]: "①错 ②错 ③对"});
  const criteria = question.criteria.map(c => (c.label.includes("判断") ? c.max : 0));
  attempt.marks[question.id] = {score: criteria.reduce((sum, value) => sum + value, 0), criteria, source: "manual"};
  assert.equal(evidence(attempt).D4, "部分证据");
});

test("diagnostic picker groups the 17 units under the 7 rational topics", () => {
  const groups = plain(core.diagnosticGroups(topics.rat));
  assert.deepEqual(groups.map(group => group.name), Object.values(topics.rat.points));
  assert.ok(groups.every(group => group.units.length >= 1 && group.units.length <= 3), "每个主题下最多3个小知识点");
  const listed = groups.flatMap(group => group.units.map(unit => unit.id));
  assert.deepEqual(listed.slice().sort(), Object.keys(topics.rat.diagnosticUnits).sort(), "分组后不能丢失或重复评测单元");
  const absolute = groups.find(group => group.point === "M7-RAT-03");
  assert.deepEqual(absolute.units.map(unit => unit.name), ["相反数", "绝对值", "逆向距离"]);
});

test("quick diagnosis covers breadth, depth and height of every topic", () => {
  for (const group of core.diagnosticGroups(topics.rat)) {
    for (const side of ["A", "B"]) {
      const spec = core.makeSession(topics.rat, "diagnostic", {unit: "quick", group: group.point, side});
      const layer = question => spec.layers[question.id];
      assert.ok(spec.questions.length > 0, group.name + " 应有可用诊断题");
      for (const unit of group.units) {
        const mine = spec.questions.filter(question => question.unit === unit.id);
        assert.ok(mine.some(question => layer(question) === "breadth" && ["D3", "D5"].includes(question.dimensionV2)), unit.name + " 缺少广度题");
        assert.ok(mine.some(question => layer(question) === "depth" && ["D6", "D4"].includes(question.dimensionV2)), unit.name + " 缺少深度题");
      }
      const height = spec.questions.filter(question => layer(question) === "height");
      assert.equal(height.length, 1, group.name + " 应有1道高度题");
      assert.equal(height[0].dimensionV2, "D5", "高度题是非同构变式应用");
      const challenge = spec.questions.filter(question => layer(question) === "challenge");
      assert.equal(challenge.length, 1, group.name + " 应有1道选做挑战题");
      assert.ok(["D7", "D8"].includes(challenge[0].dimensionV2), "挑战题是综合迁移或探索论证");
      assert.match(challenge[0].prompt, /^【选做挑战】/, "挑战题要标明选做");
      assert.ok(spec.questions.every(question => question.side === side));
      assert.equal(new Set(spec.questions.map(question => question.id)).size, spec.questions.length, "题目不能重复");
    }
  }
  const absolute = core.makeSession(topics.rat, "diagnostic", {unit: "quick", group: "M7-RAT-03", side: "A"});
  assert.ok(absolute.questions.some(question => question.id === "M7-RAT-03b-D6-A"), "绝对值深度题优先考逆向推理");
  assert.ok(absolute.questions.some(question => question.id === "M7-RAT-03b-D5-A"), "绝对值主题高度题为字母条件化简");
  assert.equal(core.sessionLabel(absolute), "相反数与绝对值 · 快速诊断");
  const retest = core.makeSession(topics.rat, "diagnostic", {unit: "quick", group: "M7-RAT-03", side: "B"});
  assert.equal(core.sessionLabel(retest), "相反数与绝对值 · 快速复测");
  assert.notEqual(absolute.key, retest.key);
});

test("quick result reports breadth, depth and height separately", () => {
  const spec = core.makeSession(topics.rat, "diagnostic", {unit: "quick", group: "M7-RAT-03", side: "A"});
  const attempt = core.makeAttempt(spec, Object.fromEntries(spec.questions.map(question => [question.id, "作答"])));
  for (const question of spec.questions) attempt.marks[question.id] = {score: spec.layers[question.id] === "breadth" ? question.max : 0, source: "manual"};
  assert.deepEqual(plain(core.quickLayers(attempt)).map(entry => [entry.name, entry.status]),
    [["广度", "本次通过"], ["深度", "需补学"], ["变式提高", "需补学"], ["高度（选做挑战）", "需补学"]]);
  // 挑战题留空或做错，都不影响小知识点的判断。
  const easy = core.makeAttempt(spec, Object.fromEntries(spec.questions.filter(q => spec.layers[q.id] !== "challenge").map(q => [q.id, "作答"])));
  for (const question of spec.questions) if (spec.layers[question.id] !== "challenge") easy.marks[question.id] = {score: question.max, source: "manual"};
  assert.ok(core.quickSummary(easy, topics.rat).every(entry => entry.status === "本次通过" && !entry.followUp));
  assert.equal(plain(core.quickLayers(easy)).at(-1).status, "未作答");
});

test("quick result points only the failed sub-points to a full diagnosis without repeating questions", () => {
  const spec = core.makeSession(topics.rat, "diagnostic", {unit: "quick", group: "M7-RAT-03", side: "A"});
  const answers = Object.fromEntries(spec.questions.map(question => [question.id, "作答"]));
  const attempt = core.makeAttempt(spec, answers);
  assert.equal(attempt.group, "M7-RAT-03");
  for (const question of spec.questions) {
    const full = question.unit !== "03b";
    attempt.marks[question.id] = {score: full ? question.max : 0, source: "manual"};
  }
  const summary = plain(core.quickSummary(attempt, topics.rat));
  assert.deepEqual(summary.map(entry => [entry.name, entry.status, entry.followUp]),
    [["相反数", "本次通过", false], ["绝对值", "需补学", true], ["逆向距离", "本次通过", false]]);
  const pending = core.makeAttempt(spec, answers);
  assert.ok(core.quickSummary(pending, topics.rat).every(entry => entry.status === "待核对" && !entry.followUp), "未核对前不推荐");
  const followUp = core.makeSession(topics.rat, "diagnostic", {unit: "03b", side: "A", dim: "core", exclude: attempt.items.map(item => item.id)});
  const seen = new Set(attempt.items.map(item => item.id));
  assert.ok(followUp.questions.length >= 3);
  assert.ok(followUp.questions.every(question => !seen.has(question.id)), "完整诊断不应重复快速诊断做过的题");
  assert.notEqual(followUp.key, core.makeSession(topics.rat, "diagnostic", {unit: "03b", side: "A"}).key);
});

test("DeepMind links point to real thinking-course stages", () => {
  const links = topics.rat.thinking;
  assert.ok(Object.keys(links).length >= 10);
  const thinking = ["抽象思维", "逻辑推理", "数形结合", "整体与分解", "逆向思维", "变化与函数", "数据与概率", "数学建模"];
  for (const [cell, link] of Object.entries(links)) {
    assert.ok(thinking.includes(link.type), cell + " 不是八种思维之一");
    assert.match(link.stage, /^L[1-6]$/);
  }
  // 每道选做挑战都要有思维关联
  for (const slot of Object.values(topics.rat.quickChallenge)) assert.ok(links[slot.replace("M7-RAT-", "")], slot + " 缺少 DeepMind 关联");
  // 本机有 DeepMind 仓库时，核对锚点确实存在
  const deepmind = path.join(ROOT, "../../deepmind_doc/02-学科思维/数学");
  if (!fs.existsSync(deepmind)) return;
  const slug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\- ]/gu, "").replace(/ /g, "-");
  for (const [cell, link] of Object.entries(links)) {
    const [file, anchor] = decodeURIComponent(link.url.split("/02-学科思维/数学/")[1]).split("#");
    const text = fs.readFileSync(path.join(deepmind, file), "utf8");
    const anchors = text.split("\n").filter(line => line.startsWith("## ")).map(line => slug(line.slice(3)));
    assert.ok(anchors.includes(anchor), cell + " 的锚点不存在：" + anchor);
    assert.ok(text.includes("## " + link.stage + " "), cell + " 阶段不符");
  }
});

test("result suggests DeepMind only for reviewed questions that were missed", () => {
  const spec = core.makeSession(topics.rat, "diagnostic", {unit: "quick", group: "M7-RAT-03", side: "A"});
  const attempt = core.makeAttempt(spec, Object.fromEntries(spec.questions.map(q => [q.id, "作答"])));
  assert.equal(core.thinkingSuggestions(attempt, topics.rat).length, 0, "未核对时不提示");
  for (const q of spec.questions) attempt.marks[q.id] = {score: q.id === "M7-RAT-03b-D6-A" ? 0 : q.max, source: "manual"};
  const links = plain(core.thinkingSuggestions(attempt, topics.rat));
  assert.deepEqual(links.map(link => [link.type, link.stage, link.units]), [["逻辑推理", "L5", ["绝对值"]]]);
  const blank = core.makeAttempt(spec, {});
  assert.equal(core.thinkingSuggestions(blank, topics.rat).length, 0, "留空的题不提示");
});


test("unanswered quick diagnosis is not mistaken for a knowledge gap", () => {
  const spec = core.makeSession(topics.rat, "diagnostic", {unit: "quick", group: "M7-RAT-03", side: "A"});
  const record = core.makeAttempt(spec, {});
  assert.ok(core.quickSummary(record, topics.rat).every(entry => entry.status === "未作答" && !entry.followUp));
});


test("rational comprehensive assessments cover all themes and retain separate sessions", () => {
  const topic = topics.rat;
  assert.equal(Object.keys(topic.comprehensiveSets).length, Object.keys(topic.points).length + 1);
  for (const [group, set] of Object.entries(topic.comprehensiveSets)) {
    const spec = core.makeSession(topic, "comprehensive", {group});
    assert.equal(spec.questions.length, set.ids.length);
    assert.ok(spec.questions.some(q => q.comprehensive && q.relatedUnits.length >= 2));
    assert.equal(core.sessionLabel(spec), set.title);
    assert.equal(core.makeAttempt(spec, {}).kind, "comprehensive");
    assert.ok(spec.questions.every(q => q.manualOnly));
  }
  const chapter = core.makeSession(topic, "comprehensive", {group:"chapter"});
  assert.equal(new Set(chapter.questions.map(q=>q.point)).size,Object.keys(topic.points).length);
  assert.ok(chapter.questions.every(q=>q.comprehensive));
});


test("real number diagnostics have independent pairs, complete core dimensions and comprehensive sessions", () => {
  const topic = topics.real;
  assert.equal(Object.keys(topic.diagnosticUnits).length, 10);
  for (const unit of Object.keys(topic.diagnosticUnits)) {
    for (const dim of ["D2","D3","D4","D5"]) {
      const a = core.makeSession(topic,"diagnostic",{unit,side:"A",dim}).questions;
      const b = core.makeSession(topic,"diagnostic",{unit,side:"B",dim}).questions;
      assert.equal(a.length,1); assert.equal(b.length,1); assert.notEqual(a[0].prompt,b[0].prompt);
    }
  }
  for (const group of core.diagnosticGroups(topic)) {
    const s = core.makeSession(topic,"diagnostic",{unit:"quick",group:group.point,side:"A"});
    assert.ok(s.questions.length >= group.units.length*2+2);
    assert.ok(s.questions.every(q=>q.side==="A"));
  }
  const s = core.makeSession(topic,"comprehensive",{group:"chapter"});
  assert.equal(s.questions.length,6);
  assert.ok(s.questions.every(q=>q.comprehensive));
  const attempt=submit(topic,"comprehensive","2026-12-05",{group:"chapter"},perfectAnswer,false);
  assert.ok(core.grade(attempt).pending>0);
  const paper=fs.readFileSync(path.join(__dirname,"../../..",topic.paper),"utf8");
  assert.match(paper,/real-diagnostic/); assert.match(paper,/real-comprehensive/);
});


test("real-number matrix and rubric answers match the bank", () => {
  const topic=topics.real;
  const matrix=fs.readFileSync(path.join(__dirname,"../../..","七年级上/数学/实数/实数-评测矩阵.md"),"utf8");
  const answers=fs.readFileSync(path.join(__dirname,"../../..","七年级上/答案/数学/实数-多维评测答案.md"),"utf8");
  for(const q of topic.practice){assert.ok(matrix.includes(q.id));assert.ok(matrix.includes(q.prompt));assert.ok(answers.includes(q.id));assert.ok(answers.includes(q.sample));assert.equal(q.criteria.reduce((s,c)=>s+c.max,0),q.max);}
  for(const group of core.diagnosticGroups(topic))for(const side of ["A","B"]){const spec=core.makeSession(topic,"diagnostic",{unit:"quick",group:group.point,side});assert.equal(spec.questions.length,group.units.length*2+2);assert.equal(new Set(spec.questions.map(q=>q.id)).size,spec.questions.length);}
});


test("real-number documents follow the rational-number chapter layout", () => {
  const topic=topics.real, root=path.join(__dirname,"../../..");
  assert.equal(topic.lesson,"七年级上/数学/实数/实数.md");
  assert.equal(topic.paper,"七年级上/数学/实数/实数-专项测评.md");
  for(const name of ["实数.md","实数-评测矩阵.md","实数-专项测评.md","实数-分层训练.md"]) assert.ok(fs.existsSync(path.join(root,"七年级上/数学/实数",name)));
});


test("algebra diagnostic pairs, quick layers and chapter comprehensive are connected",()=>{
 const topic=topics.alg; assert.equal(Object.keys(topic.diagnosticUnits).length,11);
 for(const unit of Object.keys(topic.diagnosticUnits))for(const dim of ["D2","D3","D4","D5"])for(const side of ["A","B"])assert.equal(core.makeSession(topic,"diagnostic",{unit,dim,side}).questions.length,1);
 for(const group of core.diagnosticGroups(topic))for(const side of ["A","B"]){const spec=core.makeSession(topic,"diagnostic",{unit:"quick",group:group.point,side});assert.equal(spec.questions.length,group.units.length*2+2);assert.ok(spec.questions.every(q=>q.side===side));}
 assert.equal(core.makeSession(topic,"comprehensive",{group:"chapter"}).questions.length,5);
 const root=path.join(__dirname,"../../..");const matrix=fs.readFileSync(path.join(root,"七年级上/数学/代数式/代数式-评测矩阵.md"),"utf8");const answers=fs.readFileSync(path.join(root,"七年级上/答案/数学/代数式-多维评测答案.md"),"utf8");for(const q of topic.practice){assert.ok(matrix.includes(q.id));assert.ok(matrix.includes(q.prompt));assert.ok(answers.includes(q.sample));assert.equal(q.criteria.reduce((s,c)=>s+c.max,0),q.max);}
});


test("equation chapter has unified diagnosis and both lesson links",()=>{
 const topic=topics.eq;assert.equal(Object.keys(topic.diagnosticUnits).length,20);
 for(const unit of Object.keys(topic.diagnosticUnits))for(const dim of ["D2","D3","D4","D5"])for(const side of ["A","B"])assert.equal(core.makeSession(topic,"diagnostic",{unit,dim,side}).questions.length,1);
 for(const group of core.diagnosticGroups(topic))for(const side of ["A","B"]){const spec=core.makeSession(topic,"diagnostic",{unit:"quick",group:group.point,side});assert.equal(spec.questions.length,group.units.length*2+2);assert.ok(spec.questions.every(q=>q.side===side));}
 assert.equal(core.makeSession(topic,"comprehensive",{group:"chapter"}).questions.length,10);
 const root=path.join(__dirname,"../../..");for(const point of Object.keys(topic.points)){const [file,heading]=core.lessonLink(topic,point).split("#");assert.ok(fs.readFileSync(path.join(root,file),"utf8").includes("## "+heading));}
 const matrix=fs.readFileSync(path.join(root,"七年级上/数学/一元一次方程/一元一次方程-评测矩阵.md"),"utf8"),answers=fs.readFileSync(path.join(root,"七年级上/答案/数学/一元一次方程-多维评测答案.md"),"utf8");for(const q of topic.practice){assert.ok(matrix.includes(q.id));assert.ok(matrix.includes(q.prompt));assert.ok(answers.includes(q.sample));assert.equal(q.criteria.reduce((s,c)=>s+c.max,0),q.max);}
});


test("geometry chapter has independent diagnostic pairs and comprehensive entry",()=>{
 const topic=topics.geo;assert.equal(Object.keys(topic.diagnosticUnits).length,14);
 for(const unit of Object.keys(topic.diagnosticUnits))for(const dim of ["D2","D3","D4","D5"])for(const side of ["A","B"])assert.equal(core.makeSession(topic,"diagnostic",{unit,dim,side}).questions.length,1);
 for(const group of core.diagnosticGroups(topic))for(const side of ["A","B"]){const spec=core.makeSession(topic,"diagnostic",{unit:"quick",group:group.point,side});assert.equal(spec.questions.length,group.units.length*2+2);assert.ok(spec.questions.every(q=>q.side===side));}
 assert.equal(core.makeSession(topic,"comprehensive",{group:"chapter"}).questions.length,6);
 const root=path.join(__dirname,"../../..");const lesson=fs.readFileSync(path.join(root,topic.lesson),"utf8");for(const point of Object.keys(topic.points))assert.ok(lesson.includes("## "+topic.points[point]));
 const matrix=fs.readFileSync(path.join(root,"七年级上/数学/图形的初步知识/图形的初步知识-评测矩阵.md"),"utf8"),answers=fs.readFileSync(path.join(root,"七年级上/答案/数学/图形的初步知识-多维评测答案.md"),"utf8");for(const q of topic.practice){assert.ok(matrix.includes(q.id));assert.ok(matrix.includes(q.prompt));assert.ok(answers.includes(q.sample));assert.equal(q.criteria.reduce((s,c)=>s+c.max,0),q.max);}
});

test("math locator resolves all 72 units and targets one dimension",()=>{
 const rows=core.mathUnits(topics);
 assert.equal(rows.length,72);
 assert.equal(new Set(rows.map(r=>r.id)).size,72);
 const row=core.mathUnits(topics,"M7-EQ-03a")[0];
 assert.equal(row.topic.key,"eq");
 assert.equal(row.unit,"03a");
 assert.ok(core.mathUnits(topics,"去括号").some(r=>r.id===row.id));
 assert.equal(core.mathUnits(topics,"不存在的知识单元").length,0);
 const result=core.targetedMathSession(row,"D4","B",{attempts:[],drafts:{}});
 assert.equal(result.spec.questions.length,1);
 assert.equal(result.spec.questions[0].id,"M7-EQ-03a-D4-B");
 assert.equal(result.recorded,false);
 assert.equal(core.targetedMathSession(row,"D4","B",{attempts:[{items:[{id:result.spec.questions[0].id}]}]}).recorded,true);
 assert.equal(core.targetedMathSession(row,"D4","B",{drafts:{[result.spec.key]:{}}}).draft,true);
 assert.throws(()=>core.targetedMathSession(row,"D9","B",{}));
});
