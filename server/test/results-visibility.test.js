import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, waitFor, ADMIN_SECRET } from './helpers.js';

test('an open question shows in no standings, and results stay with the host until the end', async () => {
  const server = await startServer();
  const c = api(server.base);
  try {
    const token = (await c.post('/quiz', { title: 't' }, { 'x-admin-secret': ADMIN_SECRET })).body.adminToken;
    const host = { 'x-admin-token': token };
    const questionId = (await c.post(`/quiz/${token}/question`, {
      text: 'q', type: 'single_choice', answers: [{ text: 'a', isCorrect: true }, { text: 'b' }]
    })).body.questionId;
    await c.put(`/quiz/${token}`, { title: 't', getReadySeconds: 2 });
    const s = (await c.post(`/quiz/${token}/session`, { useTimers: false })).body;
    const p = (await c.post(`/join/${s.joinCode}/register`, { displayName: 'p' })).body;
    await c.post(`/join/${s.joinCode}/register`, { displayName: 'other' }); // keeps the question open
    await c.post(`/session/${s.sessionId}/start`, {}, host);
    const state = await waitFor(c, s.sessionId, x => x.currentPhase === 'question');
    await c.post('/answer', { ...p, questionId, answerId: state.answers.find(a => a.text === 'a').id });

    const scoreOfP = async () => (await c.get(`/session/${s.sessionId}/current`)).body.scores.find(x => x.name === 'p').score;
    assert.equal(await scoreOfP(), 0);
    for (const path of ['results', 'stats', 'export']) {
      assert.equal((await c.get(`/session/${s.sessionId}/${path}`)).status, 403, path);
      assert.equal((await c.get(`/session/${s.sessionId}/${path}`, { 'x-admin-token': 'wrong' })).status, 403, path);
    }
    const hostView = await c.get(`/session/${s.sessionId}/results`, host);
    assert.equal(hostView.status, 200);
    assert.equal(hostView.body.scores.find(x => x.name === 'p').score, 0);

    await c.post(`/session/${s.sessionId}/close-question`, {}, host);
    await waitFor(c, s.sessionId, x => x.status === 'finished', 30000);
    assert.equal(await scoreOfP(), 1);
    assert.equal((await c.get(`/session/${s.sessionId}/results`)).status, 200);
  } finally {
    await server.stop();
  }
});
