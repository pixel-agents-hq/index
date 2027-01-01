import { createServer } from 'node:http';

import { afterEach, describe, expect, it } from 'vitest';

import { deployedCommit, isNewer, waitForDeployment } from './wait-for-deployment.mjs';

const OLD = 'a'.repeat(40);
const MINE = 'b'.repeat(40);
const NEXT = 'c'.repeat(40);

const servers = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** A server giving these `[status, body]` answers in turn, repeating the last one. */
async function serve(...answers) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    const [status, body] = answers.length > 1 ? answers.shift() : answers[0];
    response.writeHead(status).end(body);
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const meta = (apiCommit) => [200, JSON.stringify({ apiCommit })];

/** Waits for MINE against the given answers from the API and from GitHub. */
async function wait(api, github = [[200, '{"status":"behind"}']], timeoutMs = 2000) {
  const environment = await serve(...api);
  const compare = await serve(...github);
  const log = [];
  const result = waitForDeployment({
    commit: MINE,
    ask: () => deployedCommit(environment.url),
    newer: (candidate) =>
      isNewer(candidate, MINE, { apiUrl: compare.url, repository: 'owner/repo' }),
    timeoutMs,
    intervalMs: 5,
    log: (line) => log.push(line),
  });
  return { result, log, compared: compare.requests };
}

describe('waitForDeployment', () => {
  it('waits through an unavailable API and the previous commit', async () => {
    const { result, log, compared } = await wait([
      [530, 'error code: 1033'],
      [200, '<html>starting</html>'],
      meta(OLD),
      meta(OLD),
      [502, ''],
      meta(MINE),
    ]);
    await expect(result).resolves.toBe('deployed');
    expect(log[0]).toBe('Not yet: HTTP 530');
    expect(log[1]).toMatch(/^Not yet: no usable answer/);
    expect(log.slice(2)).toEqual([`Not yet: running ${OLD}`, 'Not yet: HTTP 502']);
    // Asked once, not on every poll.
    expect(compared).toEqual([`/repos/owner/repo/compare/${MINE}...${OLD}?per_page=1`]);
  });

  it('stops when a newer commit has taken over', async () => {
    const { result } = await wait([meta(OLD), meta(NEXT)], [
      [200, '{"status":"behind"}'],
      [200, '{"status":"ahead"}'],
    ]);
    await expect(result).resolves.toBe('overtaken');
  });

  it('asks GitHub again after an error', async () => {
    const { result } = await wait([meta(NEXT)], [
      [500, ''],
      [200, '{"status":"ahead"}'],
    ]);
    await expect(result).resolves.toBe('overtaken');
  });

  it('times out with the last state, also for a commit GitHub does not know', async () => {
    const { result } = await wait([meta(NEXT)], [[404, '{}']], 50);
    await expect(result).rejects.toThrow(`Last seen: running ${NEXT}`);
  });

  it('times out when the API reports no commit', async () => {
    const { result } = await wait([meta(null)], undefined, 50);
    await expect(result).rejects.toThrow('apiCommit is null');
  });
});
