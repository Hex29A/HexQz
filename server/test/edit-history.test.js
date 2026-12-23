import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, waitFor, ADMIN_SECRET } from './helpers.js';

test('editing a question keeps the answers given in earlier sessions', async () => {
  const server = await startServer();
  const c = api(server.base);
  try {
    const token = (await c.post('/quiz', { title: 't' }, { 'x-admin-secret': ADMIN_SECRET })).body.adminToken;
    const host = { 'x-admin-token': token };
    const create = async (type) => (await c.post(`/quiz/${token}/question`, {
      text: type, type, answers: [{ text: 'a', isCorrect: true }, { text: 'b' }]
    })).body.questionId;
    const questionId = await create('single_choice');
    await c.put(`/quiz/${token}`, { title: 't', getReadySeconds: 2 });
    const s = (await c.post(`/quiz/${token}/session`, { useTimers: false })).body;
    const p = (await c.post(`/join/${s.joinCode}/register`, { displayName: 'p' })).body;
    await c.post(`/session/${s.sessionId}/start`, {}, host);
    const state = await waitFor(c, s.sessionId, x => x.currentPhase === 'question');
    await c.post('/answer', { ...p, questionId, answerId: state.answers.find(a => a.text === 'b').id });
    await waitFor(c, s.sessionId, x => x.currentPhase !== 'question');

    const edit = await c.put(`/quiz/${token}/question/${questionId}`, {
      text: 'typo fixed', answers: [{ text: 'new', isCorrect: true }, { text: 'b' }, { text: 'a' }]
    });
    assert.equal(edit.status, 200);
    const question = (await c.get(`/quiz/${token}`)).body.questions[0];
    assert.deepEqual(question.answers.map(a => a.text), ['new', 'b', 'a']);
    const results = (await c.get(`/session/${s.sessionId}/results`, host)).body;
    assert.equal(results.breakdown.p[0].answer, 'b');
  } finally {
    await server.stop();
  }
});
