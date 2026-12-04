import type { NetworkInterfaceInfo } from 'node:os';

// Command-line flags for `review-boss` / `server/main.ts`. Flags win over env, env over defaults.
export interface CliOptions {
  host: string;
  port: number;
  open: boolean;
  help: boolean;
  version: boolean;
}

export const USAGE = `Usage: review-boss [--host <addr>] [--port <n>] [--no-open] [--rebuild] [--version]

  --host <addr>  Address to bind (default 0.0.0.0 = every interface; env HOST)
  --port <n>     Port (default 4317; env PORT)
  --no-open      Don't open the browser (env REVIEW_BOSS_NO_OPEN)
  --rebuild      Rebuild the UI before starting (launcher only)
  --version      Print the version
  -h, --help     Show this help`;

function toPort(value: string): number {
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > 65_535) throw new Error(`Invalid port: ${value}`);
  return port;
}

// The options before any flag: the env's, else the defaults. The port is checked once flags are read.
function envOptions(env: Record<string, string | undefined>): {
  host: string;
  port: string;
  open: boolean;
} {
  const envHost = env['HOST'];
  const noOpen = env['REVIEW_BOSS_NO_OPEN'];
  return {
    host: envHost === undefined || envHost === '' ? '0.0.0.0' : envHost,
    port: env['PORT'] ?? '4317',
    open: noOpen === undefined || noOpen === '',
  };
}

export function parseOptions(argv: string[], env: Record<string, string | undefined>): CliOptions {
  let { host, port, open } = envOptions(env);
  let help = false;
  let version = false;
  const args = [...argv];
  for (let arg = args.shift(); arg !== undefined; arg = args.shift()) {
    const [flag = '', inline] = arg.split(/=(.*)/s, 2);
    const value = () => {
      const v = inline ?? args.shift();
      if (v === undefined || v === '') throw new Error(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--host': {
        host = value();
        continue;
      }
      case '--port': {
        port = value();
        continue;
      }
      case '--no-open': {
        open = false;
        continue;
      }
      case '--version': {
        version = true;
        continue;
      }
      case '--help':
      case '-h': {
        help = true;
        continue;
      }
      default: {
        throw new Error(`Unknown option: ${arg}`);
      }
    }
  }
  return { host, port: toPort(port), open, help, version };
}

type Interfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

/** URLs the server answers on: localhost plus each non-loopback IPv4 when bound to every interface. */
export function reachableUrls(
  host: string,
  port: number,
  interfaces: Interfaces,
): [string, ...string[]] {
  const url = (addr: string) => {
    const hostPart = addr.includes(':') ? `[${addr}]` : addr;
    return `http://${hostPart}:${port}/`;
  };
  if (host !== '0.0.0.0' && host !== '::') return [url(host)];
  const external = Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter((i) => i.family === 'IPv4' && !i.internal)
    .map((i) => url(i.address));
  return [url('127.0.0.1'), ...external];
}
