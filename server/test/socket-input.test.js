import { test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws'; // ships with socket.io
import { startServer, api, sleep } from './helpers.js';

test('malformed socket payloads are ignored and the server keeps running', async () => {
  const server = await startServer();
  try {
    const socket = new WebSocket(`${server.base.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`);
    await new Promise(r => socket.once('message', r)); // open packet
    socket.send('40');
    await new Promise(r => socket.once('message', r)); // namespace joined
    for (const event of ['join:session', 'host:session', 'rejoin:session']) {
      for (const payload of [null, 1, { sessionId: {}, adminToken: 'x', participantId: 'x' }, { sessionId: 'x', adminToken: {}, participantId: {} }]) {
        socket.send('42' + JSON.stringify([event, payload]));
      }
    }
    await sleep(500);
    assert.equal((await api(server.base).get('/version')).status, 200, server.log());
    socket.close();
  } finally {
    await server.stop().catch(() => {});
  }
});
