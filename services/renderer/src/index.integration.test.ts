/**
 * The service as its own process, because what matters here is how that process
 * ends: with an error when Vite or the browser dies under it, so that it gets
 * restarted, and with 0 when it is told to stop.
 */

import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { freePort } from './devServer.js';
import type { ReadyBody } from './server.js';

const SERVICE_DIR = fileURLToPath(new URL('..', import.meta.url));
const LAYOUT = fs.readFileSync(path.join(SERVICE_DIR, '../../seed/blue-office/layout.json'), 'utf8');

let service: ChildProcess;
let exit: Promise<unknown[]>;
let output: string;
let url: string;
let cacheDir: string;
let vite: number;
let browser: number;

/** The service's own child whose command line matches. */
function childPid(pattern: RegExp): number {
  for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n')) {
    const [, pid, ppid, args = ''] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    if (Number(ppid) === service.pid && pattern.test(args)) return Number(pid);
  }
  throw new Error(`The service has no child matching ${pattern.source}:\n${output}`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function ready(): Promise<ReadyBody | null> {
  const response = await fetch(`${url}/ready`).catch(() => null);
  return response?.ok ? ((await response.json()) as ReadyBody) : null;
}

/** Resolves to whether the render succeeded, once the service is working on it. */
async function startRender(): Promise<{ succeeded: Promise<boolean> }> {
  const succeeded = fetch(`${url}/render`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: LAYOUT,
  }).then(
    (response) => response.ok,
    () => false,
  );
  await expect.poll(async () => (await ready())?.inFlight, { interval: 10, timeout: 10_000 }).toBe(1);
  return { succeeded };
}

async function expectNothingLeft(): Promise<void> {
  await expect.poll(() => [vite, browser].filter(isAlive), { timeout: 10_000 }).toEqual([]);
}

beforeEach(async () => {
  const port = await freePort();
  url = `http://127.0.0.1:${port}`;
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-index-exit-'));
  output = '';
  service = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVICE_DIR,
    env: {
      ...process.env,
      RENDERER_HOST: '127.0.0.1',
      RENDERER_PORT: String(port),
      RENDERER_CACHE_DIR: cacheDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  exit = once(service, 'close');
  const onData = (chunk: Buffer) => (output += chunk.toString());
  service.stdout?.on('data', onData);
  service.stderr?.on('data', onData);

  while (!(await ready())) {
    if (service.exitCode !== null) throw new Error(`The service did not start:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  vite = childPid(/\.bin\/vite/);
  browser = childPid(/headless/);
});

afterEach(async () => {
  // Only still running if a test failed. SIGTERM, so that it takes its children along.
  service.kill('SIGTERM');
  await exit;
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

describe('the service process', () => {
  it('exits with an error when Vite dies, failing the render in flight', async () => {
    const { succeeded } = await startRender();
    process.kill(vite, 'SIGKILL');

    expect(await exit).toEqual([1, null]);
    expect(await succeeded).toBe(false);
    expect(output).toContain('Vite dev server was killed by SIGKILL');
    await expectNothingLeft();
  });

  it('exits with an error when the browser dies', async () => {
    process.kill(browser, 'SIGKILL');

    expect(await exit).toEqual([1, null]);
    expect(output).toContain('The browser exited');
    await expectNothingLeft();
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('exits with 0 on %s, also if Vite dies meanwhile', async (signal) => {
    const { succeeded } = await startRender();
    service.kill(signal);
    process.kill(vite, 'SIGKILL');

    expect(await exit).toEqual([0, null]);
    expect(await succeeded).toBe(false);
    expect(output).not.toContain('cannot render any more');
    await expectNothingLeft();
  });
});
