// Monaco smoke check (#30): production-builds web/smoke/monaco.html (the real DiffEditor and
// CodeEditor on a Ruby diff and a TypeScript file) with the app's Vite config, serves it, and
// drives headless Chromium over CDP in a dark and a light theme. Fails unless both editors show
// several syntax colours, the diff shows inserted/removed tinting, and nothing logs an error
// (also while switching files in both editors).
//   npm run smoke:monaco [-- <screenshot dir>]     CHROME=<binary> to pick the browser
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

import { build } from 'vite';

const root = resolve(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'smoke-monaco-'));
const shots = resolve(process.argv[2] ?? work);
mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const outDir = join(work, 'dist');
await build({
  configFile: join(root, 'vite.config.ts'),
  logLevel: 'error',
  build: {
    outDir,
    emptyOutDir: true,
    rollupOptions: { input: join(root, 'web/smoke/monaco.html') },
  },
});

const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.ttf': 'font/ttf',
};
const server = createServer((req, res) => {
  const file = join(outDir, decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname));
  if (!file.startsWith(outDir) || !existsSync(file)) return res.writeHead(404).end();
  res
    .writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
    .end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/smoke/monaco.html`;

const profile = join(work, 'chrome');
const chrome = spawn(
  process.env.CHROME ?? 'chromium',
  [
    '--headless=new',
    '--no-sandbox',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
);
let wsUrl;
for (let i = 0; wsUrl === undefined && i < 100; i++) {
  await sleep(100);
  try {
    const port = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n', 1)[0];
    wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(
      (t) => t.type === 'page',
    )?.webSocketDebuggerUrl;
  } catch {
    // Not listening yet: try again.
  }
}
if (!wsUrl) throw new Error('Chromium did not start (set CHROME=<binary>)');

const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener('open', r));
const pending = new Map();
let errors = [];
ws.addEventListener('message', (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) {
    pending.get(d.id)(d.result);
    pending.delete(d.id);
  }
  const error = pageError(d);
  if (error !== null) errors.push(error);
});

// The exception, console error or warning, or log error a DevTools message reports; null if none.
function pageError(d) {
  if (d.method === 'Runtime.exceptionThrown')
    return d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text;
  if (d.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(d.params.type))
    return d.params.args.map((a) => a.value ?? a.description).join(' ');
  if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error')
    return `${d.params.entry.text} ${d.params.entry.url ?? ''}`;
  return null;
}
const send = (() => {
  let id = 0;
  return (method, params = {}) =>
    new Promise((r) => {
      const i = ++id;
      pending.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
})();
await send('Runtime.enable');
await send('Log.enable');
await send('Emulation.setDeviceMetricsOverride', {
  width: 1000,
  height: 640,
  deviceScaleFactor: 1,
  mobile: false,
});

// Distinct token colours per editor and the diff's decorations.
const probe = `(() => {
  const colours = (sel) => new Set([...document.querySelectorAll(sel + ' .view-line span[class*=mtk]')]
    .filter((s) => s.textContent.trim()).map((s) => getComputedStyle(s).color)).size;
  const diff = document.querySelector('[data-smoke=diff]');
  return {
    diffColours: colours('[data-smoke=diff] .editor.modified'),
    codeColours: colours('[data-smoke=code]'),
    inserted: diff.querySelectorAll('.line-insert, .char-insert').length,
    removed: diff.querySelectorAll('.char-delete, .inline-deleted-text, .line-delete').length,
  };
})()`;

// Polls the probe until both editors are coloured and the diff is tinted, or 15 s pass;
// returns the last probe result.
async function waitForEditors() {
  let result;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    result = (await send('Runtime.evaluate', { expression: probe, returnByValue: true })).result
      .value;
    if (
      result &&
      result.diffColours >= 3 &&
      result.codeColours >= 3 &&
      result.inserted &&
      result.removed
    )
      break;
  }
  return result;
}

let failed = false;
for (const theme of ['navy', 'paper']) {
  errors = [];
  await send('Page.navigate', { url: `${base}?theme=${theme}` });
  const result = await waitForEditors();
  // Switch files in both editors (unmount + mount, as CodePane does) and back: nothing may log.
  for (let i = 0; i < 4; i++) {
    await send('Runtime.evaluate', { expression: 'window.smokeSwitch()' });
    await sleep(400);
  }
  await sleep(500); // let late worker errors arrive
  const shot = join(shots, `monaco-${theme}.png`);
  writeFileSync(
    shot,
    Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'),
  );
  const problems = [
    result?.diffColours >= 3 || `diff: ${result?.diffColours} token colours (want >= 3)`,
    result?.codeColours >= 3 || `code view: ${result?.codeColours} token colours (want >= 3)`,
    result?.inserted > 0 || 'diff: no inserted-line tint',
    result?.removed > 0 || 'diff: no removed-line marks',
    ...errors.filter((e) => !e.includes('favicon')).map((e) => `console: ${e}`),
  ].filter((p) => p !== true);
  console.log(
    `${problems.length > 0 ? 'FAIL' : 'ok'}  ${theme}  ${JSON.stringify(result)}  ${shot}`,
  );
  for (const p of problems) console.log(`      ${p}`);
  failed ||= problems.length > 0;
}

ws.close();
chrome.kill();
server.close();
process.exit(failed ? 1 : 0);
