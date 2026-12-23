import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, api, ADMIN_SECRET } from './helpers.js';

test('repeated wrong secrets in the header are rate limited, correct ones are not counted', async () => {
  const server = await startServer();
  const c = api(server.base);
  try {
    for (let i = 0; i < 15; i++) {
      assert.equal((await c.get('/admin/quizzes', { 'x-admin-secret': ADMIN_SECRET })).status, 200);
    }
    for (let i = 0; i < 10; i++) {
      assert.equal((await c.get('/admin/quizzes', { 'x-admin-secret': 'wrong' })).status, 401);
    }
    assert.equal((await c.get('/admin/quizzes', { 'x-admin-secret': 'wrong' })).status, 429);
    assert.equal((await c.post('/quiz', { title: 't' }, { 'x-admin-secret': 'wrong' })).status, 429);
  } finally {
    await server.stop();
  }
});
