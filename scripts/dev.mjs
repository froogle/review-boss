// `npm run dev`: API under `tsx watch` plus the Vite dev server with HMR.
// Open http://127.0.0.1:4317/ — Vite proxies /api to the API server.
// HOST sets Vite's bind address (default 127.0.0.1); the API always stays on 127.0.0.1.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The project's own binaries, not whatever `tsx`/`vite` comes first on PATH.
const bin = (name) => fileURLToPath(new URL(`../node_modules/.bin/${name}`, import.meta.url));

const apiPort = process.env.API_PORT ?? '4318';
const env = { ...process.env, PORT: apiPort, API_PORT: apiPort, REVIEW_BOSS_NO_OPEN: '1' };
const apiEnv = { ...env, HOST: '127.0.0.1' };

const children = [
  spawn(bin('tsx'), ['watch', '--clear-screen=false', 'server/main.ts'], {
    stdio: 'inherit',
    env: apiEnv,
  }),
  spawn(bin('vite'), [], { stdio: 'inherit', env }),
];

const stop = () => {
  for (const c of children) c.kill('SIGTERM');
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
// If either side dies, take the other down too.
for (const c of children)
  c.on('exit', (code) => {
    stop();
    process.exitCode = code === null ? 0 : code; // null: ended by a signal
  });
