import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { startServer, api, waitFor, sleep, ADMIN_SECRET } from './helpers.js';

let server, c, db;
const secretHeader = { 'x-admin-secret': ADMIN_SECRET };

before(async () => {
  server = await startServer();
  c = api(server.base);
  db = new Database(server.dbPath, { readonly: true });
});
after(async () => { db?.close(); await server?.stop(); });

async function createQuiz() {
  const r = await c.post('/quiz', { title: 'Testquiz' }, secretHeader);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.adminToken;
}

async function addEstimation(token, correctValue) {
  const r = await c.post(`/quiz/${token}/question`, { text: 'Uppskatta', type: 'estimation', correctValue, answers: [] });
  assert.equal(r.status, 201);
  return r.body.questionId;
}

async function addSingleChoice(token) {
  const r = await c.post(`/quiz/${token}/question`, {
    text: 'Huvudstad?', type: 'single_choice',
    answers: [{ text: 'Paris', isCorrect: true }, { text: 'Oslo', isCorrect: false }]
  });
  assert.equal(r.status, 201);
  return r.body.questionId;
}

async function createSession(token, opts = {}) {
  const r = await c.post(`/quiz/${token}/session`, { useTimers: false, ...opts });
  assert.equal(r.status, 201);
  return r.body;
}

async function register(joinCode, displayName) {
  const r = await c.post(`/join/${joinCode}/register`, { displayName });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.ok(r.body.participantSecret, 'registration returns a secret');
  return { participantId: r.body.participantId, participantSecret: r.body.participantSecret };
}

function answer(who, questionId, payload) {
  return c.post('/answer', { ...who, questionId, ...payload });
}

async function start(sessionId, token) {
  const r = await c.post(`/session/${sessionId}/start`, {}, { 'x-admin-token': token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return waitFor(c, sessionId, s => s.currentPhase === 'question');
}

function scoresByName(state) {
  return Object.fromEntries(state.scores.map(s => [s.name, s.score]));
}

test('#6: /api/status is gone', async () => {
  const r = await c.get('/status');
  assert.equal(r.status, 404);
});

test('#10: creating a quiz requires the admin secret', async () => {
  const r = await c.post('/quiz', { title: 'Öppet?' });
  assert.equal(r.status, 401);
  const r2 = await c.post('/quiz', { title: 'Fel' }, { 'x-admin-secret': 'wrong' });
  assert.equal(r2.status, 401);
});

test('#10: upload requires admin secret or a valid quiz token', async () => {
  const r = await fetch(server.base + '/api/upload', { method: 'POST' });
  assert.equal(r.status, 401);
});

test('#2: admin cookie is a random session token, not the secret', async () => {
  const login = await c.post('/admin/login', { password: ADMIN_SECRET });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie');
  assert.ok(cookie.startsWith('admin_session='));
  const tokenValue = cookie.split(';')[0].split('=')[1];
  assert.notEqual(tokenValue, ADMIN_SECRET);
  assert.equal(tokenValue.length, 64);
  // token works, the raw secret in the cookie does not
  const ok = await c.get('/admin/quizzes', { Cookie: `admin_session=${tokenValue}` });
  assert.equal(ok.status, 200);
  const bad = await c.get('/admin/quizzes', { Cookie: `admin_session=${ADMIN_SECRET}` });
  assert.equal(bad.status, 401);
  // logout revokes
  const out = await c.post('/admin/logout', {}, { Cookie: `admin_session=${tokenValue}` });
  assert.equal(out.status, 200);
  const after = await c.get('/admin/quizzes', { Cookie: `admin_session=${tokenValue}` });
  assert.equal(after.status, 401);
});

test('#20: login cookie is not Secure on plain http', async () => {
  const login = await c.post('/admin/login', { password: ADMIN_SECRET });
  assert.equal(login.status, 200);
  assert.doesNotMatch(login.headers.get('set-cookie'), /Secure/);
});

test('#3: admin login is rate limited', async () => {
  let last;
  for (let i = 0; i < 11; i++) {
    last = await c.post('/admin/login', { password: 'nope' });
  }
  assert.equal(last.status, 429);
});

test('#16 #9 #7 #19 #18: full game flow scores correctly', async () => {
  const token = await createQuiz();
  const estimationId = await addEstimation(token, 100);
  const choiceId = await addSingleChoice(token);
  const s1 = await createSession(token);
  const [a, b, cId] = await Promise.all(['Anna', 'Bo', 'Cia'].map(n => register(s1.joinCode, n)));

  const state = await start(s1.sessionId, token);
  assert.equal(state.question.id, estimationId);
  // #7: no answer key while the question is open
  assert.equal(state.question.correctValue, null);

  // #9: revising an answer must not keep the earlier (faster) response time
  await answer(a, estimationId, { textAnswer: '5' });
  const firstTime = db.prepare('SELECT response_time_ms FROM response WHERE participant_id = ?').get(a.participantId).response_time_ms;
  await sleep(400);
  await answer(a, estimationId, { textAnswer: '100' });
  const secondTime = db.prepare('SELECT response_time_ms FROM response WHERE participant_id = ?').get(a.participantId).response_time_ms;
  assert.ok(secondTime >= firstTime + 300, `revised time ${secondTime} should be later than ${firstTime}`);

  // #8: answering as someone else (right id, wrong secret) is rejected
  const spoof = await c.post('/answer', { participantId: b.participantId, participantSecret: a.participantSecret, questionId: estimationId, textAnswer: '1' });
  assert.equal(spoof.status, 403);
  const noSecret = await c.post('/answer', { participantId: b.participantId, questionId: estimationId, textAnswer: '1' });
  assert.equal(noSecret.status, 403);

  await answer(b, estimationId, { textAnswer: '90' });
  await answer(cId, estimationId, { textAnswer: '50' });

  // All answered -> early close -> estimation scored
  const closed = await waitFor(c, s1.sessionId, s => s.currentPhase !== 'question');
  assert.equal(closed.question.correctValue, 100, '#7: answer key revealed after close');

  // #16: untimed => only the closest scores, 1 point, not multiplied by the number of questions
  const scores = scoresByName(closed);
  assert.deepEqual(scores, { Anna: 1, Bo: 0, Cia: 0 });

  // #16: a second session on the same quiz is scored independently
  const s2 = await createSession(token);
  const d = await register(s2.joinCode, 'Dan');
  await start(s2.sessionId, token);
  await answer(d, estimationId, { textAnswer: '100' });
  const closed2 = await waitFor(c, s2.sessionId, s => s.currentPhase !== 'question');
  assert.deepEqual(scoresByName(closed2), { Dan: 1 });
  const s1Again = (await c.get(`/session/${s1.sessionId}/current`)).body;
  assert.deepEqual(scoresByName(s1Again), { Anna: 1, Bo: 0, Cia: 0 }, 'session 1 untouched by session 2');

  // Move session 1 on to the single-choice question
  await waitFor(c, s1.sessionId, s => ['scoreboard', 'waiting_for_continue'].includes(s.currentPhase), 15000);
  const cont = await c.post(`/session/${s1.sessionId}/continue`, {}, { 'x-admin-token': token });
  assert.equal(cont.status, 200);
  const q2 = await waitFor(c, s1.sessionId, s => s.currentPhase === 'question' && s.question.id === choiceId);
  const wrong = q2.answers.find(x => x.text === 'Oslo');
  await answer(cId, choiceId, { answerId: wrong.id });

  // #19: override awards on the session's scale (untimed => 1 point), not a flat 10
  const responses = await c.get(`/session/${s1.sessionId}/question/${choiceId}/responses`, { 'x-admin-token': token });
  assert.equal(responses.status, 200);
  const ciaResponse = responses.body.find(r => r.displayName === 'Cia');
  const ov = await c.post(`/session/${s1.sessionId}/override`, { responseId: ciaResponse.id, isCorrect: true }, { 'x-admin-token': token });
  assert.equal(ov.status, 200);
  assert.equal(ov.body.pointsDiff, 1);

  // #18: editing and deleting a question that already has responses works
  const edit = await c.put(`/quiz/${token}/question/${choiceId}`, {
    text: 'Huvudstad i Frankrike?', type: 'single_choice',
    answers: [{ text: 'Paris', isCorrect: true }, { text: 'Lyon', isCorrect: false }]
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  const del = await c.del(`/quiz/${token}/question/${estimationId}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal(db.prepare('SELECT COUNT(*) c FROM response WHERE question_id = ?').get(estimationId).c, 0);
  // Session cascade: deleting a session removes its participants and responses
  const delSession = await c.del(`/quiz/${token}/session/${s2.sessionId}`);
  assert.equal(delSession.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM participant WHERE session_id = ?').get(s2.sessionId).c, 0);
});

test('estimation: classic scoring, timed or not, gives the closest answer(s) 1 point', async () => {
  const token = await createQuiz();
  const estimationId = await addEstimation(token, 100);

  const timed = await createSession(token, { useTimers: true, answerTimeSeconds: 30 });
  const [a, b, cId] = await Promise.all(['Anna', 'Bo', 'Cia'].map(n => register(timed.joinCode, n)));
  await start(timed.sessionId, token);
  await answer(a, estimationId, { textAnswer: '100' });
  await answer(b, estimationId, { textAnswer: '90' });
  await answer(cId, estimationId, { textAnswer: '50' });
  const closed = await waitFor(c, timed.sessionId, s => s.currentPhase !== 'question');
  // New quizzes score classic: only the closest answer counts (other modes: scoring.test.js)
  assert.deepEqual(scoresByName(closed), { Anna: 1, Bo: 0, Cia: 0 });

  const untimed = await createSession(token);
  const [d, e, f] = await Promise.all(['Dan', 'Eva', 'Fia'].map(n => register(untimed.joinCode, n)));
  await start(untimed.sessionId, token);
  await answer(d, estimationId, { textAnswer: '98' });
  await answer(e, estimationId, { textAnswer: '102' });
  await answer(f, estimationId, { textAnswer: '50' });
  const closed2 = await waitFor(c, untimed.sessionId, s => s.currentPhase !== 'question');
  assert.deepEqual(scoresByName(closed2), { Dan: 1, Eva: 1, Fia: 0 });
  assert.equal(db.prepare('SELECT is_correct FROM response WHERE participant_id = ?').get(f.participantId).is_correct, 0);
});

test('#27: multiple_choice is scored and reported without the old comma-text encoding', async () => {
  const token = await createQuiz();
  const mcQ = await c.post(`/quiz/${token}/question`, {
    text: 'Vilka är primtal?', type: 'multiple_choice',
    answers: [{ text: '2', isCorrect: true }, { text: '3', isCorrect: true }, { text: '4', isCorrect: false }]
  });
  assert.equal(mcQ.status, 201);
  // A free_text correct answer containing a comma used to collide with the
  // multiple_choice encoding (both lived in text_answer, split on ',').
  const ftQ = await c.post(`/quiz/${token}/question`, {
    text: 'Hälsning?', type: 'free_text', answers: [{ text: 'Hej, hopp', isCorrect: true }]
  });
  assert.equal(ftQ.status, 201);

  const s = await createSession(token);
  const p = await register(s.joinCode, 'Mika');
  const state = await start(s.sessionId, token);
  const two = state.answers.find(a => a.text === '2').id;
  const three = state.answers.find(a => a.text === '3').id;
  // Single participant: the question early-closes as soon as this answer
  // lands, so answer once (correctly) rather than testing revision here.
  await answer(p, mcQ.body.questionId, { answerId: [two, three] });
  await waitFor(c, s.sessionId, st => st.currentPhase !== 'question');

  await waitFor(c, s.sessionId, st => ['scoreboard', 'waiting_for_continue'].includes(st.currentPhase), 20000);
  const cont = await c.post(`/session/${s.sessionId}/continue`, {}, { 'x-admin-token': token });
  assert.equal(cont.status, 200);
  const q2 = await waitFor(c, s.sessionId, st => st.currentPhase === 'question' && st.question.id === ftQ.body.questionId);
  assert.equal(q2.question.id, ftQ.body.questionId);
  await answer(p, ftQ.body.questionId, { textAnswer: 'Hej, hopp' });
  await waitFor(c, s.sessionId, st => st.currentPhase !== 'question');

  const results = await c.get(`/session/${s.sessionId}/results`, { 'x-admin-token': token });
  assert.equal(results.status, 200);
  const [mcRow, ftRow] = results.body.breakdown.Mika;
  assert.equal(mcRow.correct, true);
  assert.deepEqual(mcRow.answer.split(', ').sort(), ['2', '3']);
  assert.equal(ftRow.correct, true);
  assert.equal(ftRow.answer, 'Hej, hopp', 'comma in a free_text answer is not mistaken for multiple_choice ids');

  const responses = await c.get(`/session/${s.sessionId}/question/${mcQ.body.questionId}/responses`, { 'x-admin-token': token });
  const mika = responses.body.find(r => r.displayName === 'Mika' || r.participantId === p.participantId);
  assert.deepEqual((mika.answerText || '').split(', ').sort(), ['2', '3']);
});

test('#27: /admin/quizzes reports the latest session per quiz', async () => {
  const token = await createQuiz();
  const older = await createSession(token, { sessionName: 'first' });
  await sleep(1100); // created_at has second resolution
  const newer = await createSession(token, { sessionName: 'second' });

  const list = await c.get('/admin/quizzes', secretHeader);
  assert.equal(list.status, 200);
  const quiz = list.body.find(q => q.adminToken === token);
  assert.equal(quiz.sessionCount, 2);
  assert.equal(quiz.latestSessionId, newer.sessionId, `expected ${newer.sessionId}, got ${quiz.latestSessionId} (older=${older.sessionId})`);
});

test('#8: duplicate name does not leak the existing participant id', async () => {
  const token = await createQuiz();
  const s = await createSession(token);
  await register(s.joinCode, 'Eva');
  const dup = await c.post(`/join/${s.joinCode}/register`, { displayName: 'Eva' });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.participantId, undefined);
  // resume check needs the secret
  const state = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.ok(state.participants.every(p => p.id === undefined), 'no ids in public participant list');
});

test('#11: CSV export neutralises formulas and sanitises the filename', async () => {
  const token = await createQuiz();
  const r = await c.put(`/quiz/${token}`, { title: 'Fest "2026" =SUM(A1)/../x' });
  assert.equal(r.status, 200);
  const q = await c.post(`/quiz/${token}/question`, { text: '=HYPERLINK("http://evil")', type: 'free_text', answers: [{ text: 'ja', isCorrect: true }] });
  assert.equal(q.status, 201);
  const s = await createSession(token);
  await register(s.joinCode, '@Eva');
  await register(s.joinCode, '=SUM(A1)');
  const res = await fetch(`${server.base}/api/session/${s.sessionId}/export`, { headers: { 'x-admin-token': token } });
  assert.equal(res.status, 200);
  const disposition = res.headers.get('content-disposition');
  assert.match(disposition, /filename="Fest_2026_SUM_A1_.._x-results.csv"/);
  const csv = await res.text();
  assert.ok(csv.includes(`"Q1: =HYPERLINK(""http://evil"")"`), 'quotes in question text are escaped');
  assert.ok(csv.includes(`"'=SUM(A1)"`), 'formula in a name is neutralised');
  assert.ok(csv.includes(`"'@Eva"`), 'name starting with @ is neutralised');
});

test('#12: request bodies are validated', async () => {
  const bad = await c.post('/quiz', { title: 'x', themeColor: 'red' }, secretHeader);
  assert.equal(bad.status, 400);
  const badUrl = await c.post('/quiz', { title: 'x', logoUrl: 'javascript:alert(1)' }, secretHeader);
  assert.equal(badUrl.status, 400);
  const token = await createQuiz();
  const badType = await c.post(`/quiz/${token}/question`, { text: 'x', type: 'essay' });
  assert.equal(badType.status, 400);
  const badNum = await c.post(`/quiz/${token}/question`, { text: 'x', type: 'numeric', correctValue: 'abc' });
  assert.equal(badNum.status, 400);
  const badJson = await fetch(`${server.base}/api/quiz`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...secretHeader }, body: '{nope' });
  assert.equal(badJson.status, 400);
  const okRel = await c.post(`/quiz/${token}/question`, { text: 'x', type: 'free_text', imageUrl: '/uploads/a.png', answers: [{ text: 'a', isCorrect: true }] });
  assert.equal(okRel.status, 201);
  const s = await createSession(token);
  const badName = await c.post(`/join/${s.joinCode}/register`, { displayName: { $ne: 1 } });
  assert.equal(badName.status, 400);
});

test('#14: security headers are set', async () => {
  const res = await fetch(`${server.base}/api/version`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(res.headers.get('strict-transport-security'), null, 'no HSTS on plain http');
});

test('#15: demo quiz is not seeded outside development', () => {
  assert.equal(db.prepare("SELECT COUNT(*) c FROM quiz WHERE title LIKE 'Demo Quiz%'").get().c, 0);
});

test('#28: removed routes answer 404', async () => {
  const token = await createQuiz();
  const s = await createSession(token);
  const end = await c.post(`/session/${s.sessionId}/end`, {}, { 'x-admin-token': token });
  assert.equal(end.status, 404);
  const next = await c.post(`/session/${s.sessionId}/next`, {}, { 'x-admin-token': token });
  assert.equal(next.status, 404);
});

test('#21: an active session survives a server restart', async () => {
  const token = await createQuiz();
  await addSingleChoice(token);
  await addSingleChoice(token);
  const s = await createSession(token, { useTimers: true, answerTimeSeconds: 5 });
  const p = await register(s.joinCode, 'Resa');
  await start(s.sessionId, token);
  // late/closed answers are rejected once the phase moves on (engine phase check)
  const before = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.equal(before.currentPhase, 'question');
  assert.deepEqual(before.answerCount, { count: 0, total: 1, answered: [], waiting: ['Resa'] });

  // kill the server mid-question and start a new one on the same database
  await server.stop();
  db.close();
  server = await startServer({ dbPath: server.dbPath });
  c = api(server.base);
  db = new Database(server.dbPath, { readonly: true });

  // the 5 s answer timer was re-armed from question_started_at: the question closes by itself
  const closed = await waitFor(c, s.sessionId, st => st.currentPhase !== 'question', 8000);
  assert.ok(['correct_answer', 'round_result', 'scoreboard', 'waiting_for_continue'].includes(closed.currentPhase), closed.currentPhase);
  assert.ok(closed.questionStats, 'full state after reload includes stats');
  const late = await answer(p, closed.question.id, { answerId: closed.answers[0].id });
  assert.equal(late.status, 410, 'answers after close are rejected');
  // host can carry on
  await waitFor(c, s.sessionId, st => st.currentPhase === 'waiting_for_continue', 25000);
  const cont = await c.post(`/session/${s.sessionId}/continue`, {}, { 'x-admin-token': token });
  assert.equal(cont.status, 200);
  const ready = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.equal(ready.currentPhase, 'get_ready');
  assert.equal(ready.question, null, 'upcoming question hidden during get_ready');
  assert.equal(ready.questionIndex, 1);
});

test('#18: migration rebuilds tables with ON DELETE rules', () => {
  const fks = db.pragma('foreign_key_list(response)');
  const q = fks.find(f => f.table === 'question');
  const ans = fks.find(f => f.table === 'answer');
  assert.equal(q.on_delete, 'CASCADE');
  assert.equal(ans.on_delete, 'SET NULL');
});

test('hide scores until end: nothing revealed between questions', async () => {
  const token = await createQuiz();
  const put = await c.put(`/quiz/${token}`, { title: 'Testquiz', hideScoresUntilEnd: true });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  // a PUT without the field (e.g. the theme toggle) keeps the setting
  await c.put(`/quiz/${token}`, { title: 'Testquiz', lightMode: true });
  assert.equal((await c.get(`/quiz/${token}`)).body.hideScoresUntilEnd, true);

  const q1 = await addSingleChoice(token);
  const q2 = await addSingleChoice(token);
  const s = await createSession(token);
  const p = await register(s.joinCode, 'Dold');
  const host = { 'x-admin-token': token };

  const state = await start(s.sessionId, token);
  assert.equal(state.scoresHidden, true);
  assert.deepEqual(state.scores, [], 'standings not exposed mid-game');
  await answer(p, q1, { answerId: state.answers.find(a => a.text === 'Paris').id });
  const locked = await waitFor(c, s.sessionId, st => st.currentPhase !== 'question');
  assert.equal(locked.currentPhase, 'waiting_for_continue', 'straight to locked, no reveal phases');
  assert.equal(locked.questionStats, null, 'correct answer not revealed');
  assert.equal(locked.roundWinner, null);
  assert.deepEqual(locked.scores, []);
  assert.equal(locked.nextQuestion.id, q2, 'host still sees what comes next');

  await c.post(`/session/${s.sessionId}/continue`, {}, host);
  const second = await waitFor(c, s.sessionId, st => st.currentPhase === 'question' && st.question.id === q2);
  await answer(p, q2, { answerId: second.answers.find(a => a.text === 'Paris').id });
  const done = await waitFor(c, s.sessionId, st => st.status === 'finished');
  assert.equal(done.scoresHidden, false);
  assert.ok(done.scores[0].score > 0, 'final standings shown at the end');
});

test('answer count names who answered, and only names, in hidden-scores mode', async () => {
  const token = await createQuiz();
  await c.put(`/quiz/${token}`, { title: 'Testquiz', hideScoresUntilEnd: true });
  const q1 = await addSingleChoice(token);
  await addSingleChoice(token);
  const s = await createSession(token);
  const a = await register(s.joinCode, 'Alma');
  await register(s.joinCode, 'Bo');
  const state = await start(s.sessionId, token);
  assert.deepEqual(state.answerCount.answered, []);
  await answer(a, q1, { answerId: state.answers.find(x => x.text === 'Oslo').id });
  const after = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.deepEqual(after.answerCount, { count: 1, total: 2, answered: ['Alma'], waiting: ['Bo'] });
  assert.deepEqual(after.scores, [], 'names only: no scores while hidden');
  assert.equal(after.questionStats, null, 'what was answered stays hidden');
});

test('hide scores off (default): round result still shown', async () => {
  const token = await createQuiz();
  assert.equal((await c.get(`/quiz/${token}`)).body.hideScoresUntilEnd, false);
  const q1 = await addSingleChoice(token);
  await addSingleChoice(token);
  const s = await createSession(token);
  const p = await register(s.joinCode, 'Synlig');
  const state = await start(s.sessionId, token);
  assert.equal(state.scoresHidden, false);
  await answer(p, q1, { answerId: state.answers.find(a => a.text === 'Paris').id });
  await waitFor(c, s.sessionId, st => st.currentPhase === 'correct_answer');
  const adv = await c.post(`/session/${s.sessionId}/advance-phase`, {}, { 'x-admin-token': token });
  assert.equal(adv.body.phase, 'round_result');
});

test('scoreboard off: per-question splash runs, standings never shown mid-game', async () => {
  const token = await createQuiz();
  const put = await c.put(`/quiz/${token}`, { title: 'Testquiz', showScoreboard: false });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  // a PUT without the field (e.g. the theme toggle) keeps the setting
  await c.put(`/quiz/${token}`, { title: 'Testquiz', lightMode: true });
  assert.equal((await c.get(`/quiz/${token}`)).body.showScoreboard, false);

  const q1 = await addSingleChoice(token);
  const q2 = await addSingleChoice(token);
  const s = await createSession(token);
  const p = await register(s.joinCode, 'Ledare');
  const host = { 'x-admin-token': token };

  const state = await start(s.sessionId, token);
  assert.equal(state.scoreboardHidden, true);
  assert.deepEqual(state.scores, [], 'standings not exposed mid-game');
  await answer(p, q1, { answerId: state.answers.find(a => a.text === 'Paris').id });
  const reveal = await waitFor(c, s.sessionId, st => st.currentPhase === 'correct_answer');
  assert.ok(reveal.questionStats, 'the correct-answer splash still runs');
  assert.deepEqual(reveal.scores, []);

  // skipping through the splash lands on waiting_for_continue, never on the scoreboard
  await c.post(`/session/${s.sessionId}/advance-phase`, {}, host);
  const after = await waitFor(c, s.sessionId, st => st.currentPhase !== 'correct_answer');
  if (after.currentPhase === 'round_result') {
    assert.ok(after.roundWinner, 'round winner splash kept');
    await c.post(`/session/${s.sessionId}/advance-phase`, {}, host);
  }
  const waiting = await waitFor(c, s.sessionId, st => st.currentPhase !== 'round_result');
  assert.equal(waiting.currentPhase, 'waiting_for_continue');
  assert.deepEqual(waiting.scores, []);
  assert.equal(waiting.scoresHidden, false, 'not the locked hidden mode');

  await c.post(`/session/${s.sessionId}/continue`, {}, host);
  const second = await waitFor(c, s.sessionId, st => st.currentPhase === 'question' && st.question.id === q2);
  await answer(p, q2, { answerId: second.answers.find(a => a.text === 'Paris').id });
  await waitFor(c, s.sessionId, st => st.currentPhase === 'correct_answer');
  await c.post(`/session/${s.sessionId}/advance-phase`, {}, host);
  const done = await waitFor(c, s.sessionId, st => st.status === 'finished' || st.currentPhase === 'round_result');
  if (done.status !== 'finished') await c.post(`/session/${s.sessionId}/advance-phase`, {}, host);
  const finished = await waitFor(c, s.sessionId, st => st.status === 'finished');
  assert.equal(finished.scoreboardHidden, false);
  assert.ok(finished.scores[0].score > 0, 'final standings shown at the end');
});

test('quiz cover: stored, shown in the waiting state, kept and cleared', async () => {
  const token = await createQuiz();
  assert.equal((await c.get(`/quiz/${token}`)).body.showScoreboard, true, 'scoreboard on by default');
  const put = await c.put(`/quiz/${token}`, { title: 'Testquiz', coverImageUrl: '/uploads/cover.png', coverText: 'Grattis Anna!' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  await c.put(`/quiz/${token}`, { title: 'Testquiz', lightMode: true });
  const quiz = (await c.get(`/quiz/${token}`)).body;
  assert.equal(quiz.coverImageUrl, '/uploads/cover.png');
  assert.equal(quiz.coverText, 'Grattis Anna!');

  const bad = await c.put(`/quiz/${token}`, { title: 'Testquiz', coverImageUrl: 'javascript:alert(1)' });
  assert.equal(bad.status, 400);

  await addSingleChoice(token);
  const s = await createSession(token);
  const waiting = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.equal(waiting.coverImageUrl, '/uploads/cover.png');
  assert.equal(waiting.coverText, 'Grattis Anna!');

  await c.put(`/quiz/${token}`, { title: 'Testquiz', coverImageUrl: null, coverText: '' });
  const cleared = (await c.get(`/quiz/${token}`)).body;
  assert.equal(cleared.coverImageUrl, null);
  assert.ok(!cleared.coverText);
});

test('pacing: per-quiz screen times with defaults, clamped, image preloaded during get ready', async () => {
  const token = await createQuiz();
  const defaults = (await c.get(`/quiz/${token}`)).body;
  assert.deepEqual([defaults.getReadySeconds, defaults.revealSeconds, defaults.winnerSeconds], [5, 5, 4]);

  const put = await c.put(`/quiz/${token}`, { title: 'Testquiz', getReadySeconds: 2, revealSeconds: 99, winnerSeconds: 3 });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  await c.put(`/quiz/${token}`, { title: 'Testquiz', lightMode: true });
  const quiz = (await c.get(`/quiz/${token}`)).body;
  assert.deepEqual([quiz.getReadySeconds, quiz.revealSeconds, quiz.winnerSeconds], [2, 30, 3], 'clamped and kept');

  const r = await c.post(`/quiz/${token}/question`, {
    text: 'Vilken flagga?', type: 'single_choice', imageUrl: '/uploads/flagga.png',
    answers: [{ text: 'Paris', isCorrect: true }, { text: 'Oslo', isCorrect: false }]
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const s = await createSession(token);
  const begun = Date.now();
  const st = await c.post(`/session/${s.sessionId}/start`, {}, { 'x-admin-token': token });
  assert.equal(st.status, 200);
  const ready = (await c.get(`/session/${s.sessionId}/current`)).body;
  assert.equal(ready.currentPhase, 'get_ready');
  assert.equal(ready.getReadySeconds, 2);
  assert.equal(ready.preloadImageUrl, '/uploads/flagga.png');
  assert.equal(ready.question, null, 'question text still hidden');
  const q = await waitFor(c, s.sessionId, x => x.currentPhase === 'question');
  assert.ok(Date.now() - begun < 4000, 'short get ready honoured');
  assert.equal(q.preloadImageUrl, null);
});

test('auto-advance: waiting_for_continue moves on by itself, runs to the end without the host', async () => {
  const token = await createQuiz();
  await c.put(`/quiz/${token}`, { title: 'Testquiz', hideScoresUntilEnd: true, getReadySeconds: 2 });
  const q1 = await addSingleChoice(token);
  const q2 = await addSingleChoice(token);
  const s = await createSession(token, { autoAdvance: true, autoAdvanceSeconds: 1 });
  const p = await register(s.joinCode, 'Ledare');

  const first = await start(s.sessionId, token);
  assert.equal(first.autoAdvance, true, 'flag survives start');
  assert.equal(first.autoAdvanceSeconds, 1);
  const closedAt = Date.now();
  await answer(p, q1, { answerId: first.answers.find(a => a.text === 'Paris').id });
  // everyone answered -> closes -> waiting_for_continue -> (1 s) -> get_ready -> question 2, no Continue pressed
  const second = await waitFor(c, s.sessionId, st => st.currentPhase === 'question' && st.question?.id === q2, 12000);
  assert.ok(Date.now() - closedAt >= 2500, 'paused for the auto-advance delay plus get ready');
  await answer(p, q2, { answerId: second.answers.find(a => a.text === 'Paris').id });
  const done = await waitFor(c, s.sessionId, st => st.status === 'finished', 12000);
  assert.equal(done.scores[0].score, 2);
});

test('auto-advance: off by default, the host can turn it on mid-session and off again', async () => {
  const token = await createQuiz();
  await c.put(`/quiz/${token}`, { title: 'Testquiz', hideScoresUntilEnd: true, getReadySeconds: 2 });
  const q1 = await addSingleChoice(token);
  const q2 = await addSingleChoice(token);
  const s = await createSession(token);
  const p = await register(s.joinCode, 'Ledare');
  const host = { 'x-admin-token': token };
  const url = `/session/${s.sessionId}/auto-advance`;

  assert.equal((await c.post(url, { enabled: true })).status, 403, 'host only');
  assert.equal((await c.post(url, { enabled: 'yes' }, host)).status, 400, 'validated');

  const first = await start(s.sessionId, token);
  assert.equal(first.autoAdvance, false);
  await answer(p, q1, { answerId: first.answers.find(a => a.text === 'Paris').id });
  await waitFor(c, s.sessionId, st => st.currentPhase === 'waiting_for_continue');
  await sleep(2500);
  assert.equal((await c.get(`/session/${s.sessionId}/current`)).body.currentPhase, 'waiting_for_continue', 'manual mode waits for the host');

  // on, with the delay clamped: the pending wait now runs out by itself
  const on = await c.post(url, { enabled: true, seconds: 0 }, host);
  assert.equal(on.status, 200);
  assert.deepEqual([on.body.autoAdvance, on.body.autoAdvanceSeconds], [true, 1], 'delay clamped to the minimum');
  await waitFor(c, s.sessionId, st => st.currentPhase === 'question' && st.question?.id === q2, 12000);

  // off again before the next wait: it stops and waits for the host
  assert.equal((await c.post(url, { enabled: false }, host)).status, 200);
  const second = (await c.get(`/session/${s.sessionId}/current`)).body;
  await answer(p, q2, { answerId: second.answers.find(a => a.text === 'Paris').id });
  await waitFor(c, s.sessionId, st => st.status === 'finished', 6000); // last question: finishes either way
});

test('auto-advance: turning it off during the wait cancels the pending advance', async () => {
  const token = await createQuiz();
  await c.put(`/quiz/${token}`, { title: 'Testquiz', hideScoresUntilEnd: true, getReadySeconds: 2 });
  const q1 = await addSingleChoice(token);
  await addSingleChoice(token);
  const s = await createSession(token, { autoAdvance: true, autoAdvanceSeconds: 3 });
  const p = await register(s.joinCode, 'Ledare');
  const first = await start(s.sessionId, token);
  await answer(p, q1, { answerId: first.answers.find(a => a.text === 'Paris').id });
  await waitFor(c, s.sessionId, st => st.currentPhase === 'waiting_for_continue');
  await c.post(`/session/${s.sessionId}/auto-advance`, { enabled: false }, { 'x-admin-token': token });
  await sleep(4000);
  assert.equal((await c.get(`/session/${s.sessionId}/current`)).body.currentPhase, 'waiting_for_continue');
});

test('auto-advance: a restart while waiting re-arms the advance', async () => {
  const token = await createQuiz();
  await c.put(`/quiz/${token}`, { title: 'Testquiz', hideScoresUntilEnd: true, getReadySeconds: 2 });
  const q1 = await addSingleChoice(token);
  const q2 = await addSingleChoice(token);
  const s = await createSession(token, { autoAdvance: true, autoAdvanceSeconds: 4 });
  const p = await register(s.joinCode, 'Resa');
  const first = await start(s.sessionId, token);
  await answer(p, q1, { answerId: first.answers.find(a => a.text === 'Paris').id });
  await waitFor(c, s.sessionId, st => st.currentPhase === 'waiting_for_continue');

  await server.stop();
  db.close();
  server = await startServer({ dbPath: server.dbPath });
  c = api(server.base);
  db = new Database(server.dbPath, { readonly: true });

  const resumed = await waitFor(c, s.sessionId, st => st.currentPhase === 'question' && st.question?.id === q2, 15000);
  assert.equal(resumed.autoAdvance, true);
});
