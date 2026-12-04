import { homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { errorMessage } from '../shared/errors';
import { chooseRunner } from './agents/chooseRunner';
import { createCliRunner } from './agents/cliRunner';
import { createHcRunner, recoverHcRuns } from './agents/hcRunner';
import { xdgTerminals } from './agents/openTerminal';
import { spawnAgent } from './agents/spawn';
import { type CliOptions, parseOptions, reachableUrls, USAGE } from './cliOptions';
import { exec, spawnDetached } from './exec';
import { startServer } from './start';
import { readVersion } from './version';

const env = process.env;
let options: CliOptions;
try {
  options = parseOptions(process.argv.slice(2), env);
} catch (err) {
  console.error(`${errorMessage(err)}\n\n${USAGE}`);
  process.exit(2);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
// The review-boss checkout this file runs from.
const appDir = fileURLToPath(new URL('..', import.meta.url));
if (options.version) {
  console.log(await readVersion(appDir));
  process.exit(0);
}
const home = env['REVIEW_BOSS_HOME'] ?? join(homedir(), '.review-boss');
const roots = (env['REVIEW_BOSS_ROOTS'] ?? join(homedir(), 'develops')).split(':').filter(Boolean);
const webDir = fileURLToPath(new URL('../web/dist', import.meta.url));

// Agents run in herdr-core terminals when hc is available (spec §6.8, ADR 0002), else `claude -p`.
// REVIEW_BOSS_RUNNER=cli|hc overrides.
const choice = await chooseRunner(env, exec);
if (choice.fallback !== null)
  console.log(
    `Running agents with claude -p: ${choice.fallback} (set REVIEW_BOSS_RUNNER to choose).`,
  );
const useHc = choice.kind === 'hc';
const hcOptions = {
  exec,
  spawn: spawnAgent,
  userHome: homedir(),
  runsDir: join(home, 'runs'),
  env,
};
// Runs left by a server that died mid-run: give back their folder trust, end their terminals.
// Always, not only with hc as the backend now: the last server may have used it (a no-op without run dirs).
await recoverHcRuns(hcOptions);
const hcRunner = useHc ? createHcRunner(hcOptions) : null;
const runner = hcRunner ?? createCliRunner({ spawn: spawnAgent, userHome: homedir(), env });

const { host } = options;
const { app, port } = await startServer({
  home,
  roots,
  host,
  port: options.port,
  webDir,
  appDir,
  runner,
  ...(useHc && { terminals: xdgTerminals(spawnDetached) }),
  runnerFallback: choice.fallback,
  checkUpdatesOnStart: true,
});
const urls = reachableUrls(host, port, networkInterfaces());
const [url] = urls;
const urlList = urls.map((u) => `  ${u}`).join('\n');
console.log(`review-boss running${useHc ? ' (agents in hc terminals)' : ''} at:\n${urlList}`);
if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
  console.log(
    `Reachable from the network on ${host} WITHOUT authentication. Use --host 127.0.0.1 to keep it local.`,
  );
}

if (options.open) {
  const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
  exec(opener, [url]).catch(() => console.log(`Open ${url} in your browser.`));
}

// Ctrl-C, or SIGTERM (scripts/dev.mjs, tsx watch): cancel the agents and wait for their hc
// terminals, folder trust and session logs to be cleaned up. A second signal exits at once.
const stop = async () => {
  await app.close();
  await hcRunner?.close();
  process.exit(0);
};
const exitNow = () => process.exit(1);
const shutdown = () => {
  process.off('SIGINT', shutdown).off('SIGTERM', shutdown);
  process.on('SIGINT', exitNow).on('SIGTERM', exitNow);
  stop().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
  });
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
