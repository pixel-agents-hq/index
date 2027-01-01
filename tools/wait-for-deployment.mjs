#!/usr/bin/env node
/**
 * Wait until a deployed API reports this commit, or a newer one, in
 * /api/v1/meta. CI runs it after publishing (.github/workflows/ci.yml).
 *
 *   API_BASE_URL=https://api.example.com COMMIT=<full sha> \
 *     GITHUB_REPOSITORY=owner/repo node tools/wait-for-deployment.mjs
 *
 * A newer commit counts: the environment skipped or replaced this one, and
 * waiting for it would be waiting for something that never comes back. GitHub's
 * compare API decides what is newer. GH_TOKEN is optional for a public repository.
 */

import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const REQUEST_TIMEOUT_MS = 10_000;

/** The commit an API runs, or why it cannot be told. Never throws. */
export async function deployedCommit(apiBaseUrl) {
  try {
    const response = await fetch(`${apiBaseUrl}/api/v1/meta`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return { problem: `HTTP ${response.status}` };
    const { apiCommit } = await response.json();
    if (/^[0-9a-f]{40}$/.test(apiCommit)) return { commit: apiCommit };
    return { problem: `apiCommit is ${JSON.stringify(apiCommit)}` };
  } catch (error) {
    return { problem: `no usable answer (${error.cause?.code ?? error.message})` };
  }
}

/** Whether `candidate` contains `commit`; undefined if GitHub does not say. */
export async function isNewer(candidate, commit, { apiUrl, repository, token }) {
  try {
    const response = await fetch(
      `${apiUrl}/repos/${repository}/compare/${commit}...${candidate}?per_page=1`,
      {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    // 404: a commit this repository does not have, so not one of its newer ones.
    if (response.status === 404) return false;
    if (!response.ok) return undefined;
    return (await response.json()).status === 'ahead';
  } catch {
    return undefined;
  }
}

/** Resolves to `deployed` or `overtaken`; throws once the time is up. */
export async function waitForDeployment({ commit, ask, newer, timeoutMs, intervalMs, log }) {
  const deadline = Date.now() + timeoutMs;
  const older = new Set();
  let last;
  for (;;) {
    const { commit: running, problem } = await ask();
    if (running === commit) return 'deployed';
    if (running && !older.has(running)) {
      const answer = await newer(running);
      if (answer) {
        log(`Running ${running}, which is newer.`);
        return 'overtaken';
      }
      if (answer === false) older.add(running);
    }
    const state = running ? `running ${running}` : problem;
    if (state !== last) log(`Not yet: ${state}`);
    last = state;
    if (Date.now() + intervalMs > deadline) {
      throw new Error(
        `${commit} was not deployed within ${Math.round(timeoutMs / 60_000)} minutes. Last seen: ${state}.`,
      );
    }
    await sleep(intervalMs);
  }
}

async function main() {
  const { API_BASE_URL, COMMIT, GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN } = process.env;
  if (!API_BASE_URL) {
    throw new Error("API_BASE_URL is empty: set this environment's repository variable.");
  }
  if (!COMMIT || !GITHUB_REPOSITORY) throw new Error('COMMIT and GITHUB_REPOSITORY are required.');
  const github = {
    apiUrl: GITHUB_API_URL ?? 'https://api.github.com',
    repository: GITHUB_REPOSITORY,
    token: GH_TOKEN,
  };
  const result = await waitForDeployment({
    commit: COMMIT,
    ask: () => deployedCommit(API_BASE_URL),
    newer: (candidate) => isNewer(candidate, COMMIT, github),
    timeoutMs: Number(process.env.WAIT_TIMEOUT_MS ?? 25 * 60_000),
    intervalMs: Number(process.env.WAIT_INTERVAL_MS ?? 15_000),
    log: console.log,
  });
  console.log(
    result === 'deployed'
      ? `${COMMIT} is deployed.`
      : `::notice::${COMMIT} was overtaken by a newer deployment.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  });
}
