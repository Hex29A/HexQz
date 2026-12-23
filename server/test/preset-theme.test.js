import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startServer, api, ADMIN_SECRET } from './helpers.js';

const themeFile = readFileSync(new URL('../../client/src/theme.js', import.meta.url), 'utf8');
const presets = [...themeFile.match(/THEME_IDS = \[([^\]]*)\]/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);

test('every preset theme of the client can be saved', async () => {
  const server = await startServer();
  const c = api(server.base);
  try {
    const token = (await c.post('/quiz', { title: 't' }, { 'x-admin-secret': ADMIN_SECRET })).body.adminToken;
    assert.ok(presets.length >= 10);
    for (const themeColor of presets) {
      const r = await c.put(`/quiz/${token}`, { title: 't', themeColor });
      assert.equal(r.status, 200, `${themeColor}: ${JSON.stringify(r.body)}`);
      assert.equal((await c.get(`/quiz/${token}`)).body.themeColor, themeColor);
    }
    assert.equal((await c.put(`/quiz/${token}`, { title: 't', themeColor: 'nope' })).status, 400);
  } finally {
    await server.stop();
  }
});
