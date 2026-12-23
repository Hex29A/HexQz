import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, waitFor, ADMIN_SECRET } from './helpers.js';

test('answers of the wrong shape get a 400, not a 500', async () => {
  const server = await startServer();
  const c = api(server.base);
  try {
    const token = (await c.post('/quiz', { title: 't' }, { 'x-admin-secret': ADMIN_SECRET })).body.adminToken;
    const cases = {
      free_text: [{ textAnswer: { a: 1 } }, { textAnswer: ['a'] }],
      multi_part: [{ textAnswer: 'null' }, { textAnswer: { Artist: 1 } }],
      single_choice: [{ answerId: 'no-such-answer' }, { answerId: [] }]
    };
    for (const type of Object.keys(cases)) {
      await c.post(`/quiz/${token}/question`, { text: type, type, answers: [{ text: 'a', isCorrect: true, partLabel: 'Artist' }] });
    }
    await c.put(`/quiz/${token}`, { title: 't', getReadySeconds: 2 });
    const s = (await c.post(`/quiz/${token}/session`, { useTimers: false })).body;
    const p = (await c.post(`/join/${s.joinCode}/register`, { displayName: 'p' })).body;
    await c.post(`/join/${s.joinCode}/register`, { displayName: 'other' }); // keeps each question open
    await c.post(`/session/${s.sessionId}/start`, {}, { 'x-admin-token': token });
    for (const [type, payloads] of Object.entries(cases)) {
      const state = await waitFor(c, s.sessionId, x => x.currentPhase === 'question' && x.question.type === type);
      for (const payload of payloads) {
        const r = await c.post('/answer', { ...p, questionId: state.question.id, ...payload });
        assert.equal(r.status, 400, `${type} ${JSON.stringify(payload)}`);
      }
      await c.post(`/session/${s.sessionId}/close-question`, {}, { 'x-admin-token': token });
      await c.post(`/session/${s.sessionId}/continue`, {}, { 'x-admin-token': token });
    }
  } finally {
    await server.stop();
  }
});
