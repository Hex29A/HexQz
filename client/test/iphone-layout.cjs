// Layout check for the host and editor views on an iPhone-sized screen (WebKit).
// Needs Playwright with WebKit, installed server dependencies and a built client:
//   (cd server && npm install) && (cd client && npm run build && npm run test:layout)
const { webkit, devices } = require('playwright');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const SECRET = require('crypto').randomBytes(16).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const failures = [];

// A throwaway copy of the server that serves the freshly built client.
function prepareServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hexqz-layout-'));
  const server = path.join(root, 'server');
  fs.cpSync(server, dir, { recursive: true, filter: src => !['node_modules', 'public', 'data', 'uploads', 'test'].includes(path.relative(server, src)) });
  fs.symlinkSync(path.join(server, 'node_modules'), path.join(dir, 'node_modules'));
  fs.cpSync(path.join(root, 'client', 'dist'), path.join(dir, 'public'), { recursive: true });
  return dir;
}

async function main() {
  const dir = prepareServer();
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, ['index.js'], { cwd: dir, stdio: 'ignore', env: { ...process.env, PORT: String(port), DB_PATH: path.join(dir, 'test.sqlite'), ADMIN_SECRET: SECRET, NODE_ENV: 'test' } });
  const base = `http://127.0.0.1:${port}`;
  let browser;
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/version')).ok) break; } catch {} await sleep(100); }
    browser = await webkit.launch();
    const context = await browser.newContext(devices['iPhone 13']);
    const page = await context.newPage();
    const api = async (p, data, headers) => {
      const res = await context.request.post(base + '/api' + p, { data: data || {}, headers });
      if (!res.ok()) throw new Error(`${p}: ${res.status()}`);
      return res.json();
    };

    const check = async name => {
      await sleep(500);
      const problems = await page.evaluate(() => {
        const width = document.documentElement.clientWidth;
        const label = e => (e.innerText || e.getAttribute('placeholder') || e.type || e.tagName).trim().replace(/\s+/g, ' ').slice(0, 30);
        const found = [];
        const over = document.documentElement.scrollWidth - width;
        if (over > 0) found.push(`scrolls sideways by ${over} px`);
        for (const e of document.querySelectorAll('#root :is(button, a[href], input, select, textarea)')) {
          const r = e.getBoundingClientRect();
          if (!r.width || ['checkbox', 'radio', 'color', 'file'].includes(e.type)) continue;
          if (r.right > width + 0.5 || r.left < -0.5) found.push(`off screen: ${label(e)}`);
          if (e.matches('input, select, textarea') && parseFloat(getComputedStyle(e).fontSize) < 16) found.push(`text below 16 px: ${label(e)}`);
          if (e.matches('button, a[href]') && !e.closest('nav') && r.height < 40) found.push(`touch target ${Math.round(r.height)} px: ${label(e)}`);
        }
        return found;
      });
      for (const p of new Set(problems)) failures.push(`${name}: ${p}`);
    };

    await api('/admin/login', { password: SECRET });
    const quiz = await api('/quiz', { title: 'The big midwinter family quiz', themeColor: '#123456' });
    const token = quiz.adminToken;
    await api(`/quiz/${token}/question`, { text: 'Which planet is closest to the sun?', type: 'single_choice', answers: [{ text: 'Mercury', isCorrect: true }, { text: 'Venus', isCorrect: false }] });
    const archived = await api('/quiz', { title: 'Old quiz' });
    await api(`/quiz/${archived.adminToken}/archive`);
    const done = await api(`/quiz/${token}/session`, { sessionName: 'Finished', useTimers: false, autoAdvance: true, autoAdvanceSeconds: 1 });
    await api(`/join/${done.joinCode}/register`, { displayName: 'Robin' });
    const open = await api(`/quiz/${token}/session`, { sessionName: 'Open', useTimers: false });

    const openEditor = async () => {
      await page.goto(`${base}/admin/${token}`);
      await page.getByText('Sessions', { exact: true }).waitFor();
    };
    const openHost = async id => {
      await page.goto(`${base}/host/${id}?token=${token}`);
      await page.getByText('HOST CONTROL PANEL').waitFor();
    };

    await page.goto(`${base}/admin`);
    await page.getByText('midwinter').waitFor();
    await check('dashboard');
    await openEditor();
    await check('editor');
    for (const type of ['single_choice', 'free_text', 'estimation', 'multi_part']) {
      await openEditor();
      await page.getByRole('button', { name: /Add Question/ }).click();
      await page.locator('form select').selectOption(type);
      await check(`question form (${type})`);
    }
    await openHost(open.sessionId);
    await check('host, before start');
    await page.getByRole('button', { name: /Back to Lobby/ }).click();
    await check('host lobby');

    const host = { 'X-Admin-Token': token };
    await api(`/session/${done.sessionId}/start`, {}, host);
    await openHost(done.sessionId);
    await check('host, during quiz');
    for (let i = 0; i < 60; i++) {
      const sessions = await (await context.request.get(`${base}/api/quiz/${token}/sessions`)).json();
      if (sessions.find(s => s.id === done.sessionId).status === 'finished') break;
      await context.request.post(`${base}/api/session/${done.sessionId}/close-question`, { headers: host });
      await sleep(1000);
    }
    await openEditor();
    await page.getByText('Review').waitFor();
    await check('editor with a finished session');
  } finally {
    await browser?.close();
    server.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
  console.log('Layout OK');
}

main().catch(e => { console.error(e); process.exit(1); });
