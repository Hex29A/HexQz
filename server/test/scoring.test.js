// Scoring modes (issue #42): classic / bonus / kahoot across every question
// type, timed and untimed, revised answers, host override, estimation
// placement, frozen mode and a session resumed mid-question.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { startServer, api, waitFor, sleep, ADMIN_SECRET } from './helpers.js';

// The unit tests below use scoring.js directly against a throwaway database.
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'hexqz-unit-')), 'unit.sqlite');
const scoring = await import('../scoring.js');
const unitDb = (await import('../db/db.js')).default;

let server, c, db;
const secretHeader = { 'x-admin-secret': ADMIN_SECRET };

before(async () => {
  server = await startServer();
  c = api(server.base);
  db = new Database(server.dbPath, { readonly: true });
});
after(async () => { db?.close(); await server?.stop(); });

// ---------- helpers ----------
async function createQuiz(mode) {
  const r = await c.post('/quiz', { title: 'Poängquiz' }, secretHeader);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const token = r.body.adminToken;
  await setQuiz(token, { scoringMode: mode, getReadySeconds: 2, revealSeconds: 2, winnerSeconds: 2 });
  return token;
}

async function setQuiz(token, patch) {
  const r = await c.put(`/quiz/${token}`, { title: 'Poängquiz', ...patch });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

async function addQuestion(token, body) {
  const r = await c.post(`/quiz/${token}/question`, body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.questionId;
}

const addChoice = (token) => addQuestion(token, {
  text: 'Huvudstad?', type: 'single_choice',
  answers: [{ text: 'Paris', isCorrect: true }, { text: 'Oslo', isCorrect: false }]
});

async function createSession(token, opts = {}) {
  const r = await c.post(`/quiz/${token}/session`, { useTimers: false, ...opts });
  assert.equal(r.status, 201);
  return r.body;
}
const timed = (token, seconds = 30) => createSession(token, { useTimers: true, answerTimeSeconds: seconds });

async function register(joinCode, displayName) {
  const r = await c.post(`/join/${joinCode}/register`, { displayName });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { participantId: r.body.participantId, participantSecret: r.body.participantSecret };
}

const answer = (who, questionId, payload) => c.post('/answer', { ...who, questionId, ...payload });

async function start(sessionId, token) {
  const r = await c.post(`/session/${sessionId}/start`, {}, { 'x-admin-token': token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return waitFor(c, sessionId, s => s.currentPhase === 'question');
}

const scoresByName = (state) => Object.fromEntries(state.scores.map(s => [s.name, s.score]));
const closedPhase = (sessionId) => waitFor(c, sessionId, s => s.currentPhase !== 'question', 15000);
const answerId = (state, text) => state.answers.find(a => a.text === text).id;
const responseOf = (who, questionId) => db.prepare('SELECT * FROM response WHERE participant_id = ? AND question_id = ?').get(who.participantId, questionId);
const scoreOf = (who) => db.prepare('SELECT score FROM participant WHERE id = ?').get(who.participantId).score;

// score must always equal the sum of what the responses were paid
function assertScoreIsSum(who) {
  const sum = db.prepare('SELECT COALESCE(SUM(points_awarded), 0) s FROM response WHERE participant_id = ?').get(who.participantId).s;
  assert.ok(Math.abs(scoreOf(who) - sum) < 1e-9, `score ${scoreOf(who)} != sum of points ${sum}`);
}

const T = 30;
const r2 = (n) => Math.round(n * 100) / 100;
// The rule from the issue, written out independently of scoring.js.
function expectedCorrect(mode, isTimed, ms) {
  if (mode === 'classic') return 1;
  if (mode === 'bonus') return 3;
  return isTimed ? 500 + Math.round(500 * (1 - Math.min(ms, T * 1000) / (T * 1000))) : 500;
}

// ---------- unit: the formulas ----------
test('formulas: the issue example (T=30 s, A right at 4 s, B right at 20 s, C wrong)', () => {
  const { correctPoints } = scoring;
  assert.deepEqual([correctPoints('classic', 4000, 30), correctPoints('classic', 20000, 30)], [1, 1]);
  assert.deepEqual([correctPoints('bonus', 4000, 30) + 1, correctPoints('bonus', 20000, 30)], [4, 3]);
  assert.deepEqual([correctPoints('kahoot', 4000, 30), correctPoints('kahoot', 20000, 30)], [933, 667]);
});

test('formulas: kahoot never goes below 500 for a correct answer, untimed has no speed part', () => {
  const { correctPoints, partialPoints } = scoring;
  assert.equal(correctPoints('kahoot', 0, 30), 1000);
  assert.equal(correctPoints('kahoot', 30000, 30), 500);
  assert.equal(correctPoints('kahoot', 31000, 30), 500, 'a hair past the limit (clock skew) is still 500');
  assert.equal(correctPoints('kahoot', null, 30), 500);
  assert.equal(correctPoints('kahoot', 1234, 0), 500, 'untimed');
  assert.equal(correctPoints('bonus', 1234, 0), 3);
  assert.equal(correctPoints('classic', 1234, 0), 1);
  assert.equal(partialPoints('classic', 1000, 0, 1, 2), 0.5);
  assert.equal(partialPoints('bonus', 1000, 0, 1, 2), 1.5);
  assert.equal(partialPoints('kahoot', 0, 30, 1, 2), 500);
  assert.equal(partialPoints('kahoot', 0, 30, 0, 2), 0);
});

test('formulas: dense ranking gives equal distances the same place', () => {
  assert.deepEqual(scoring.denseRanks([0, 10, 10, 30, 0.1 + 0.2 - 0.3]), [0, 1, 1, 2, 0]);
});

// ---------- unit: the fastest-answer bonus is idempotent and follows verdicts ----------
test('bonus: shared on an exact tie, recomputed (not stacked) when applied twice or after a verdict changes', () => {
  const U = unitDb;
  U.prepare("INSERT INTO quiz (id, title, admin_token, scoring_mode) VALUES ('uq', 'U', 'utok', 'bonus')").run();
  U.prepare("INSERT INTO question (id, quiz_id, sort_order, text, type) VALUES ('uqq', 'uq', 0, 'Q', 'single_choice')").run();
  U.prepare("INSERT INTO session (id, quiz_id, join_code, status, answer_time_seconds, scoring_mode) VALUES ('us', 'uq', 'UUUUUU', 'active', 30, 'bonus')").run();
  const ins = U.prepare('INSERT INTO participant (id, session_id, display_name, score) VALUES (?, ?, ?, ?)');
  const resp = U.prepare('INSERT INTO response (id, participant_id, question_id, is_correct, points_awarded, response_time_ms) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [id, name, ok, ms] of [['a', 'A', 1, 2000], ['b', 'B', 1, 2000], ['c', 'C', 1, 5000], ['d', 'D', 0, 100]]) {
    ins.run(id, 'us', name, ok ? 3 : 0);
    resp.run('r' + id, id, 'uqq', ok, ok ? 3 : 0, ms);
  }
  const question = { id: 'uqq', type: 'single_choice' };
  const score = (id) => U.prepare('SELECT score FROM participant WHERE id = ?').get(id).score;
  const snapshot = () => ['a', 'b', 'c', 'd'].map(score);

  scoring.applyFastestBonus(question, 'us');
  assert.deepEqual(snapshot(), [4, 4, 3, 0], 'exact tie: both fastest get +1; the wrong, even faster, answer gets nothing');
  scoring.applyFastestBonus(question, 'us');
  scoring.applyFastestBonus(question, 'us');
  assert.deepEqual(snapshot(), [4, 4, 3, 0], 'idempotent');

  // host marks A wrong: B keeps the bonus alone, A loses its bonus along with the base
  U.prepare('UPDATE response SET is_correct = 0, points_awarded = 0, bonus_points = 0 WHERE id = ?').run('ra');
  U.prepare('UPDATE participant SET score = 0 WHERE id = ?').run('a');
  scoring.applyFastestBonus(question, 'us');
  assert.deepEqual(snapshot(), [0, 4, 3, 0]);

  // B goes too: the bonus moves to C
  U.prepare('UPDATE response SET is_correct = 0, points_awarded = 0, bonus_points = 0 WHERE id = ?').run('rb');
  U.prepare('UPDATE participant SET score = 0 WHERE id = ?').run('b');
  scoring.applyFastestBonus(question, 'us');
  assert.deepEqual(snapshot(), [0, 0, 4, 0]);

  // an untimed session never gets a speed bonus
  U.prepare('UPDATE session SET answer_time_seconds = NULL WHERE id = ?').run('us');
  U.prepare('UPDATE response SET points_awarded = 3, bonus_points = 0 WHERE id = ?').run('rc');
  U.prepare('UPDATE participant SET score = 3 WHERE id = ?').run('c');
  scoring.applyFastestBonus(question, 'us');
  assert.equal(score('c'), 3);
});

test('mode resolution: frozen on the session, else the quiz, else derived from the timer', () => {
  const { sessionMode } = scoring;
  assert.equal(sessionMode({ scoring_mode: 'bonus', answer_time_seconds: 30 }, { scoring_mode: 'classic' }), 'bonus');
  assert.equal(sessionMode({ scoring_mode: null, answer_time_seconds: 30 }, { scoring_mode: 'classic' }), 'classic');
  assert.equal(sessionMode({ scoring_mode: null, answer_time_seconds: 30 }, { scoring_mode: null }), 'kahoot');
  assert.equal(sessionMode({ scoring_mode: null, answer_time_seconds: null }, { scoring_mode: null }), 'classic');
  assert.equal(sessionMode({ scoring_mode: null, answer_time_seconds: 30 }, { scoring_mode: 'junk' }), 'kahoot');
});

// ---------- the setting itself ----------
test('quiz setting: new quizzes default to classic, validated, kept when left out, null derives', async () => {
  const r = await c.post('/quiz', { title: 'Ny' }, secretHeader);
  const token = r.body.adminToken;
  assert.equal((await c.get(`/quiz/${token}`)).body.scoringMode, 'classic');

  await setQuiz(token, { scoringMode: 'kahoot' });
  assert.equal((await c.get(`/quiz/${token}`)).body.scoringMode, 'kahoot');
  // an unrelated save (theme toggle in the admin) must not touch it
  await setQuiz(token, { lightMode: true });
  assert.equal((await c.get(`/quiz/${token}`)).body.scoringMode, 'kahoot');

  const bad = await c.put(`/quiz/${token}`, { title: 'Ny', scoringMode: 'turbo' });
  assert.equal(bad.status, 400);
  assert.equal((await c.get(`/quiz/${token}`)).body.scoringMode, 'kahoot');

  await setQuiz(token, { scoringMode: null });
  assert.equal((await c.get(`/quiz/${token}`)).body.scoringMode, null);
});

test('quizzes without a mode (existing ones) derive it per session: timed -> kahoot, untimed -> classic', async () => {
  const token = await createQuiz(null);
  await addChoice(token);

  const t = await timed(token);
  const a = await register(t.joinCode, 'Anna');
  const st = await start(t.sessionId, token);
  assert.equal(st.scoringMode, 'kahoot');
  await answer(a, st.question.id, { answerId: answerId(st, 'Paris') });
  assert.ok(responseOf(a, st.question.id).points_awarded >= 500, 'kahoot scale');

  const u = await createSession(token);
  const b = await register(u.joinCode, 'Bo');
  const su = await start(u.sessionId, token);
  assert.equal(su.scoringMode, 'classic');
  await answer(b, su.question.id, { answerId: answerId(su, 'Paris') });
  assert.equal(responseOf(b, su.question.id).points_awarded, 1);
});

// ---------- every mode x every question type, timed and untimed ----------
async function addAllTypes(token) {
  return [
    { type: 'single_choice', id: await addChoice(token), pay: s => ({ answerId: answerId(s, 'Paris') }) },
    { type: 'true_false', id: await addQuestion(token, { text: 'Sant?', type: 'true_false', answers: [{ text: 'True', isCorrect: true }, { text: 'False', isCorrect: false }] }), pay: s => ({ answerId: answerId(s, 'True') }) },
    { type: 'multiple_choice', id: await addQuestion(token, { text: 'Primtal?', type: 'multiple_choice', answers: [{ text: '2', isCorrect: true }, { text: '3', isCorrect: true }, { text: '4', isCorrect: false }] }), pay: s => ({ answerId: [answerId(s, '2'), answerId(s, '3')] }) },
    { type: 'free_text', id: await addQuestion(token, { text: 'Fri?', type: 'free_text', answers: [{ text: 'Paris', isCorrect: true }] }), pay: () => ({ textAnswer: 'paris' }) },
    { type: 'numeric', id: await addQuestion(token, { text: 'Tal?', type: 'numeric', correctValue: 10, tolerance: 1, answers: [] }), pay: () => ({ textAnswer: '10.5' }) },
    { type: 'multi_part', id: await addQuestion(token, { text: 'Låt?', type: 'multi_part', answers: [{ text: 'ABBA', isCorrect: true, partLabel: 'Artist' }, { text: 'Waterloo', isCorrect: true, partLabel: 'Song' }] }), pay: () => ({ textAnswer: JSON.stringify({ Artist: 'ABBA', Song: 'fel' }) }) },
    { type: 'estimation', id: await addQuestion(token, { text: 'Gissa', type: 'estimation', correctValue: 100, answers: [] }), pay: () => ({ textAnswer: '100' }) }
  ];
}

async function playAllTypes(mode, isTimed) {
  const token = await createQuiz(mode);
  const questions = await addAllTypes(token);
  const s = isTimed ? await timed(token, T) : await createSession(token);
  const solo = await register(s.joinCode, 'Solo');
  let state = await start(s.sessionId, token);
  assert.equal(state.scoringMode, mode);

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    state = await waitFor(c, s.sessionId, st => st.currentPhase === 'question' && st.question?.id === q.id, 15000);
    const res = await answer(solo, q.id, q.pay(state));
    assert.equal(res.status, 200, `${mode} ${q.type}: ${JSON.stringify(res.body)}`);
    const closed = await closedPhase(s.sessionId);
    const row = responseOf(solo, q.id);
    const base = expectedCorrect(mode, isTimed, row.response_time_ms);
    const label = `${mode}/${isTimed ? 'timed' : 'untimed'}/${q.type}`;

    let expected;
    if (q.type === 'multi_part') expected = r2(base * 0.5);                 // one part of two
    else if (q.type === 'estimation') expected = { classic: 1, bonus: 3, kahoot: 1000 }[mode]; // sole, exact: place one, no extra for exact
    else expected = base + (mode === 'bonus' && isTimed ? 1 : 0);           // sole correct answer is also the fastest
    assert.equal(row.points_awarded, expected, label);
    assert.equal(row.is_correct, q.type === 'multi_part' ? 0 : 1, label);

    // the phone's "+X": what was just paid is in the close payload and the polled state
    assert.equal(closed.questionPoints[solo.participantId], expected, `${label}: +X in state`);
    assertScoreIsSum(solo);
    if (i < questions.length - 1) {
      const cont = await c.post(`/session/${s.sessionId}/continue`, {}, { 'x-admin-token': token });
      assert.equal(cont.status, 200);
    }
  }
}

for (const mode of ['classic', 'bonus', 'kahoot']) {
  test(`all question types score right in ${mode} mode (timed and untimed)`, async () => {
    await Promise.all([playAllTypes(mode, true), playAllTypes(mode, false)]);
  });
}

// ---------- the issue example, end to end ----------
for (const [mode, expected] of [['classic', [1, 1, 0]], ['bonus', [4, 3, 0]], ['kahoot', null]]) {
  test(`${mode}: two right answers at different speeds and one wrong`, async () => {
    const token = await createQuiz(mode);
    const qid = await addChoice(token);
    const s = await timed(token, T);
    // Bo registers first so that a tie-break, not insertion order, decides the standings
    const [bo, anna, cia] = [await register(s.joinCode, 'Bo'), await register(s.joinCode, 'Anna'), await register(s.joinCode, 'Cia')];
    const st = await start(s.sessionId, token);
    await answer(anna, qid, { answerId: answerId(st, 'Paris') });
    await sleep(700);
    await answer(bo, qid, { answerId: answerId(st, 'Paris') });
    await answer(cia, qid, { answerId: answerId(st, 'Oslo') });
    const closed = await closedPhase(s.sessionId);
    const scores = scoresByName(closed);

    if (expected) assert.deepEqual([scores.Anna, scores.Bo, scores.Cia], expected);
    else {
      const ta = responseOf(anna, qid).response_time_ms, tb = responseOf(bo, qid).response_time_ms;
      assert.deepEqual([scores.Anna, scores.Bo, scores.Cia], [expectedCorrect('kahoot', true, ta), expectedCorrect('kahoot', true, tb), 0]);
      assert.ok(scores.Anna > scores.Bo && scores.Bo >= 500);
    }
    assert.equal(closed.scores[0].name, 'Anna', 'faster answer ranks first (classic: by the tie-break)');
    for (const p of [anna, bo, cia]) assertScoreIsSum(p);

    // results and CSV keep their format and use the same order
    const results = (await c.get(`/session/${s.sessionId}/results`, { 'x-admin-token': token })).body;
    assert.equal(results.scores[0].name, 'Anna');
    assert.deepEqual(Object.keys(results.breakdown).sort(), ['Anna', 'Bo', 'Cia']);
    assert.deepEqual(Object.keys(results.breakdown.Anna[0]).sort(), ['answer', 'correct', 'points', 'question']);
  });
}

// ---------- estimation placement ----------
test('estimation: classic closest(s) get 1, bonus 3/2/1, kahoot 1000/600/300 with dense ranking', async () => {
  const guesses = { Anna: '100', Bo: '90', Cia: '110', Dan: '70', Eva: '10' }; // distances 0, 10, 10, 30, 90
  const expected = {
    classic: { Anna: 1, Bo: 0, Cia: 0, Dan: 0, Eva: 0 },
    bonus: { Anna: 3, Bo: 2, Cia: 2, Dan: 1, Eva: 0 },
    kahoot: { Anna: 1000, Bo: 600, Cia: 600, Dan: 300, Eva: 0 }
  };
  for (const mode of ['classic', 'bonus', 'kahoot']) {
    for (const isTimed of [true, false]) {
      const token = await createQuiz(mode);
      const qid = await addQuestion(token, { text: 'Gissa', type: 'estimation', correctValue: 100, answers: [] });
      const s = isTimed ? await timed(token) : await createSession(token);
      const people = {};
      for (const name of Object.keys(guesses)) people[name] = await register(s.joinCode, name);
      await start(s.sessionId, token);
      for (const [name, g] of Object.entries(guesses)) await answer(people[name], qid, { textAnswer: g });
      const closed = await closedPhase(s.sessionId);
      assert.deepEqual(scoresByName(closed), expected[mode], `${mode} ${isTimed ? 'timed' : 'untimed'}`);
      assert.equal(responseOf(people.Eva, qid).is_correct, 0);
      assert.equal(responseOf(people.Dan, qid).is_correct, mode === 'classic' ? 0 : 1);
    }
  }
});

test('estimation: two equally close answers both win in classic', async () => {
  const token = await createQuiz('classic');
  const qid = await addQuestion(token, { text: 'Gissa', type: 'estimation', correctValue: 100, answers: [] });
  const s = await createSession(token);
  const [a, b, d] = await Promise.all(['Anna', 'Bo', 'Dan'].map(n => register(s.joinCode, n)));
  await start(s.sessionId, token);
  await answer(a, qid, { textAnswer: '98' });
  await answer(b, qid, { textAnswer: '102' });
  await answer(d, qid, { textAnswer: '50' });
  assert.deepEqual(scoresByName(await closedPhase(s.sessionId)), { Anna: 1, Bo: 1, Dan: 0 });
});

// ---------- revised answers ----------
test('a revised answer is rescored on the revision (kahoot), wrong then right and right then wrong', async () => {
  const token = await createQuiz('kahoot');
  const qid = await addChoice(token);
  const s = await timed(token, T);
  // a third player who never answers keeps the question open while the others revise
  const [a, b] = await Promise.all([register(s.joinCode, 'Anna'), register(s.joinCode, 'Bo'), register(s.joinCode, 'Idle')]);
  const st = await start(s.sessionId, token);

  await answer(a, qid, { answerId: answerId(st, 'Oslo') });
  assert.equal(scoreOf(a), 0);
  await sleep(600);
  await answer(a, qid, { answerId: answerId(st, 'Paris') });
  const row = responseOf(a, qid);
  assert.equal(row.points_awarded, expectedCorrect('kahoot', true, row.response_time_ms));
  assert.equal(scoreOf(a), row.points_awarded);

  await answer(b, qid, { answerId: answerId(st, 'Paris') });
  await sleep(300);
  await answer(b, qid, { answerId: answerId(st, 'Oslo') });
  assert.equal(responseOf(b, qid).points_awarded, 0);
  assert.equal(scoreOf(b), 0);
  await c.post(`/session/${s.sessionId}/close-question`, {}, { 'x-admin-token': token }); // host closes; Idle never answered
  await closedPhase(s.sessionId);
  assertScoreIsSum(a); assertScoreIsSum(b);
});

test('bonus: a revised answer cannot steal or duplicate the fastest bonus', async () => {
  const token = await createQuiz('bonus');
  const qid = await addChoice(token);
  const s = await timed(token, T);
  const [a, b, d] = await Promise.all([register(s.joinCode, 'Anna'), register(s.joinCode, 'Bo'), register(s.joinCode, 'Dan')]);
  const st = await start(s.sessionId, token);
  await answer(a, qid, { answerId: answerId(st, 'Paris') });
  await sleep(300);
  await answer(b, qid, { answerId: answerId(st, 'Oslo') });
  await sleep(300);
  await answer(b, qid, { answerId: answerId(st, 'Paris') }); // Bo now right, but slower than Anna
  await answer(d, qid, { answerId: answerId(st, 'Oslo') });
  const closed = await closedPhase(s.sessionId);
  assert.deepEqual(scoresByName(closed), { Anna: 4, Bo: 3, Dan: 0 });
});

// ---------- host override ----------
test('override follows the mode and the fastest bonus moves with the verdict (bonus)', async () => {
  const token = await createQuiz('bonus');
  const qid = await addChoice(token);
  const s = await timed(token, T);
  const [a, b, d] = await Promise.all([register(s.joinCode, 'Anna'), register(s.joinCode, 'Bo'), register(s.joinCode, 'Dan')]);
  const st = await start(s.sessionId, token);
  await answer(a, qid, { answerId: answerId(st, 'Paris') });
  await sleep(300);
  await answer(b, qid, { answerId: answerId(st, 'Oslo') });
  await answer(d, qid, { answerId: answerId(st, 'Oslo') });
  const closed = await closedPhase(s.sessionId);
  assert.deepEqual(scoresByName(closed), { Anna: 4, Bo: 0, Dan: 0 });

  const list = (await c.get(`/session/${s.sessionId}/question/${qid}/responses`, { 'x-admin-token': token })).body;
  const idOf = (name) => list.find(r => r.displayName === name).id;
  const override = (name, isCorrect) => c.post(`/session/${s.sessionId}/override`, { responseId: idOf(name), isCorrect }, { 'x-admin-token': token });

  // Bo ruled correct: 3 points, slower than Anna so no bonus
  let ov = await override('Bo', true);
  assert.equal(ov.status, 200);
  assert.equal(ov.body.pointsDiff, 3);
  assert.deepEqual(scoresByName((await c.get(`/session/${s.sessionId}/current`)).body), { Anna: 4, Bo: 3, Dan: 0 });

  // Anna ruled wrong: she loses base and bonus, the bonus moves to Bo
  ov = await override('Anna', false);
  assert.equal(ov.body.pointsDiff, -4);
  assert.deepEqual(scoresByName((await c.get(`/session/${s.sessionId}/current`)).body), { Anna: 0, Bo: 4, Dan: 0 });

  // ruling the same thing again changes nothing
  await override('Anna', false);
  assert.deepEqual(scoresByName((await c.get(`/session/${s.sessionId}/current`)).body), { Anna: 0, Bo: 4, Dan: 0 });
  for (const p of [a, b, d]) assertScoreIsSum(p);
});

test('override pays the mode\'s correct score: classic 1, kahoot on the response time', async () => {
  for (const mode of ['classic', 'kahoot']) {
    const token = await createQuiz(mode);
    const qid = await addChoice(token);
    const s = await timed(token, T);
    const a = await register(s.joinCode, 'Anna');
    const st = await start(s.sessionId, token);
    await answer(a, qid, { answerId: answerId(st, 'Oslo') });
    await closedPhase(s.sessionId);
    const list = (await c.get(`/session/${s.sessionId}/question/${qid}/responses`, { 'x-admin-token': token })).body;
    const ov = await c.post(`/session/${s.sessionId}/override`, { responseId: list[0].id, isCorrect: true }, { 'x-admin-token': token });
    assert.equal(ov.status, 200);
    const row = responseOf(a, qid);
    assert.equal(row.points_awarded, expectedCorrect(mode, true, row.response_time_ms), mode);
    assert.equal(scoreOf(a), row.points_awarded);
  }
});

// ---------- the mode is frozen when the session starts ----------
test('editing the quiz mid-session does not change the scoring of a running session', async () => {
  const token = await createQuiz('classic');
  const q1 = await addChoice(token);
  await addChoice(token);
  const s = await timed(token, T);
  const a = await register(s.joinCode, 'Anna');
  const st = await start(s.sessionId, token);
  await setQuiz(token, { scoringMode: 'kahoot' });
  await answer(a, q1, { answerId: answerId(st, 'Paris') });
  assert.equal(scoreOf(a), 1);
  assert.equal((await c.get(`/session/${s.sessionId}/current`)).body.scoringMode, 'classic');
});

// ---------- tie-break ----------
test('classic: equal scores are ordered by the lowest total response time on correct answers', async () => {
  const token = await createQuiz('classic');
  const q1 = await addChoice(token);
  const q2 = await addChoice(token);
  await setQuiz(token, { getReadySeconds: 2 });
  const s = await timed(token, T);
  // registration order is the reverse of the expected standings
  const [slow, fast, none] = [await register(s.joinCode, 'Slow'), await register(s.joinCode, 'Fast'), await register(s.joinCode, 'None')];
  let st = await start(s.sessionId, token);
  await answer(fast, q1, { answerId: answerId(st, 'Paris') });
  await sleep(500);
  await answer(slow, q1, { answerId: answerId(st, 'Paris') });
  await answer(none, q1, { answerId: answerId(st, 'Oslo') });
  await closedPhase(s.sessionId);
  await c.post(`/session/${s.sessionId}/continue`, {}, { 'x-admin-token': token });
  st = await waitFor(c, s.sessionId, x => x.currentPhase === 'question' && x.question.id === q2, 15000);
  await answer(fast, q2, { answerId: answerId(st, 'Paris') });
  await sleep(500);
  await answer(slow, q2, { answerId: answerId(st, 'Paris') });
  await answer(none, q2, { answerId: answerId(st, 'Oslo') });
  const closed = await closedPhase(s.sessionId);
  assert.deepEqual(closed.scores.map(x => [x.name, x.score]), [['Fast', 2], ['Slow', 2], ['None', 0]]);
});

// ---------- display / phones ----------
test('the state carries the mode for the lobby rule line, and nothing else changes shape', async () => {
  const token = await createQuiz('bonus');
  await addChoice(token);
  const s = await timed(token);
  const waiting = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.scoringMode, 'bonus');
  assert.equal(waiting.answerTimeSeconds, 30);
  assert.ok(Array.isArray(waiting.participants));
});

// ---------- a session resumed mid-question ----------
test('resumeActiveSessions: a restart mid-question still scores the question once, in the frozen mode', async () => {
  const token = await createQuiz('bonus');
  const qid = await addChoice(token);
  await addChoice(token);
  const s = await timed(token, 5);
  const [a, b, d] = await Promise.all([register(s.joinCode, 'Anna'), register(s.joinCode, 'Bo'), register(s.joinCode, 'Dan')]);
  const st = await start(s.sessionId, token);
  await answer(a, qid, { answerId: answerId(st, 'Paris') });
  await sleep(300);
  await answer(b, qid, { answerId: answerId(st, 'Paris') });
  // Dan has not answered, so the question is still open when the server dies
  await setQuiz(token, { scoringMode: 'classic' }); // edited while the session runs: must not leak in
  await server.stop();
  db.close();
  server = await startServer({ dbPath: server.dbPath });
  c = api(server.base);
  db = new Database(server.dbPath, { readonly: true });

  const closed = await waitFor(c, s.sessionId, x => x.currentPhase !== 'question', 10000);
  assert.deepEqual(scoresByName(closed), { Anna: 4, Bo: 3, Dan: 0 });
  assert.equal(closed.scoringMode, 'bonus');
  assert.equal(closed.questionPoints[a.participantId], 4);

  // a second restart while the answer is revealed must not score again
  await server.stop();
  db.close();
  server = await startServer({ dbPath: server.dbPath });
  c = api(server.base);
  db = new Database(server.dbPath, { readonly: true });
  await sleep(500);
  const again = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.deepEqual(scoresByName(again), { Anna: 4, Bo: 3, Dan: 0 });
  for (const p of [a, b, d]) assertScoreIsSum(p);
});

test('a question nobody answers closes with no points and no bonus', async () => {
  const token = await createQuiz('bonus');
  await addChoice(token);
  const s = await timed(token, 5);
  await register(s.joinCode, 'Anna');
  await start(s.sessionId, token);
  const closed = await waitFor(c, s.sessionId, x => x.currentPhase !== 'question', 10000);
  assert.deepEqual(scoresByName(closed), { Anna: 0 });
});
