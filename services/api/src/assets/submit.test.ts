import type { FastifyInstance } from 'fastify';
import JSZip from 'jszip';
import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../auth/tokens.js';
import { createTestDatabase, type Harness } from '../db/test-support/harness.js';
import type { EnvelopeBody } from '../errors.js';
import { buildServer } from '../server.js';
import { characterZip, petZip, simpleAssetZip, tinyPng } from '../test-support/assetZip.js';
import { testConfig } from '../test-support/config.js';
import { insertUser } from '../test-support/layouts.js';
import type { PublicCustomAssetDetail } from './serialize.js';
import { MAX_ASSET_NAME_LENGTH } from './submit.js';

const config = testConfig({ writeRateLimit: { max: 1000, windowMs: 60_000 } });
const fakePool = { query: async () => ({ rows: [] }) };

let harness: Harness;
let app: FastifyInstance;
beforeAll(async () => {
  harness = await createTestDatabase();
  app = await buildServer({ config, pool: fakePool, db: harness.db });
});
afterAll(async () => {
  await app.close();
  await harness.close();
});

async function tokenFor(overrides: Parameters<typeof insertUser>[1] = {}) {
  const user = await insertUser(harness.db, overrides);
  const accessToken = await signAccessToken(
    { sub: user.id, role: user.role },
    config.sessionSecret,
    config.accessTokenTtlMs,
  );
  return { user, accessToken };
}

/** Mints a real API key through the moderator route — the same path a real moderator would use. */
async function mintApiKey(label: string): Promise<string> {
  const { user, accessToken } = await tokenFor({ username: `mod-for-${label}`, role: 'moderator' });
  // No Discord guild is configured in these tests, so `resolveCapability`
  // (auth/capability.ts) only ever grants 'admin' or 'user' — same
  // convention `layouts/manage.test.ts` establishes for exercising a
  // moderator-gated route without a real guild.
  assert(user.discordId !== null, 'insertUser did not give this user a Discord id');
  config.discordAdminIds.push(user.discordId);
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/moderation/api-keys',
    payload: { label },
    headers: { authorization: `Bearer ${accessToken}` },
  });
  return response.json<{ value: string }>().value;
}

function submit(query: string, zip: Buffer, headers: Record<string, string> = {}) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/assets?${query}`,
    payload: zip,
    headers: { 'content-type': 'application/zip', ...headers },
  });
}

describe('POST /api/v1/assets — authentication', () => {
  it('is impossible anonymously', async () => {
    const zip = await simpleAssetZip('ANON_CHAIR');
    const response = await submit('', zip);
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /api/v1/assets — the happy path', () => {
  it('publishes immediately, no moderator review', async () => {
    const { accessToken, user } = await tokenFor({ username: 'uploader' });
    const zip = await simpleAssetZip('HAPPY_CHAIR', { name: 'Happy Chair', category: 'chairs' });
    const response = await submit('', zip, {
      authorization: `Bearer ${accessToken}`,
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<PublicCustomAssetDetail>();
    expect(body.assetId).toBe('HAPPY_CHAIR');
    expect(body.name).toBe('Happy Chair');
    expect(body.author.username).toBe('uploader');
    expect(response.headers.location).toBe('/api/v1/assets/HAPPY_CHAIR');

    const fetched = await app.inject({ method: 'GET', url: `/api/v1/assets/${body.assetId}` });
    expect(fetched.statusCode).toBe(200);
    void user;
  });

  it('auto-suffixes a second upload that reuses the same id', async () => {
    const { accessToken: firstToken } = await tokenFor({ username: 'first-uploader' });
    const first = await submit('', await simpleAssetZip('DUP_CHAIR'), {
      authorization: `Bearer ${firstToken}`,
    });
    expect(first.statusCode).toBe(201);
    expect(first.json<PublicCustomAssetDetail>().assetId).toBe('DUP_CHAIR');

    const { accessToken: secondToken } = await tokenFor({ username: 'second-uploader' });
    const second = await submit('', await simpleAssetZip('DUP_CHAIR'), {
      authorization: `Bearer ${secondToken}`,
    });
    expect(second.statusCode).toBe(201);
    expect(second.json<PublicCustomAssetDetail>().assetId).toBe('DUP_CHAIR_2');
  });

  it('rejects an oversized upload before ever unzipping it', async () => {
    const tinyLimitConfig = testConfig({ writeRateLimit: { max: 1000, windowMs: 60_000 }, maxAssetZipBytes: 10 });
    const tinyApp = await buildServer({ config: tinyLimitConfig, pool: fakePool, db: harness.db });
    try {
      const { accessToken } = await tokenFor({ username: 'oversized-uploader' });
      const response = await tinyApp.inject({
        method: 'POST',
        url: '/api/v1/assets',
        payload: await simpleAssetZip('TOO_BIG'),
        headers: { 'content-type': 'application/zip', authorization: `Bearer ${accessToken}` },
      });
      expect(response.statusCode).toBe(413);
    } finally {
      await tinyApp.close();
    }
  });

  it('rejects an invalid manifest with field-level issues', async () => {
    const { accessToken } = await tokenFor({ username: 'bad-manifest-uploader' });
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ id: 'not valid id', type: 'asset', category: 'misc' }));
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const response = await submit('', buffer, {
      authorization: `Bearer ${accessToken}`,
    });
    expect(response.statusCode).toBe(422);
    expect(response.json<EnvelopeBody>().issues?.length).toBeGreaterThan(0);
  });
});

describe('POST /api/v1/assets — assetKind auto-detection from zip contents (#105 follow-up)', () => {
  it('detects a pet from a manifest.json without a category field', async () => {
    const { accessToken } = await tokenFor({ username: 'pet-uploader' });
    const response = await submit('', await petZip('SUBMIT_TEST_PET', 'Bubbles'), {
      authorization: `Bearer ${accessToken}`,
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<PublicCustomAssetDetail>();
    expect(body.assetKind).toBe('pet');
    expect(body.category).toBeNull();
    expect(body.assetId).toBe('SUBMIT_TEST_PET');
    expect(body.name).toBe('Bubbles');
  });

  it("detects a character from its own manifest.json + a 128×96 PNG (no category, no manifest 'category' field)", async () => {
    const { accessToken } = await tokenFor({ username: 'character-uploader' });
    const response = await submit('', await characterZip('MY_CHARACTER', 'My Character'), {
      authorization: `Bearer ${accessToken}`,
    });
    expect(response.statusCode).toBe(201);
    const body = response.json<PublicCustomAssetDetail>();
    expect(body.assetKind).toBe('character');
    expect(body.category).toBeNull();
    expect(body.assetId).toBe('MY_CHARACTER');
    expect(body.name).toBe('My Character');
  });

  it('rejects a zip that matches none of the three kinds with a combined error', async () => {
    const { accessToken } = await tokenFor({ username: 'garbage-uploader' });
    const zip = new JSZip();
    zip.file('readme.txt', 'not an asset');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const response = await submit('', buffer, { authorization: `Bearer ${accessToken}` });
    expect(response.statusCode).toBe(422);
  });

  it('rejects a furniture category no bundled vendor manifest actually uses (#101 follow-up)', async () => {
    // The furniture manifest schema's category enum is generated from
    // furnitureCategories() against the pinned vendor's real bundled
    // manifests — 'storage' is declared in upstream's UI palette but unused
    // by any shipped asset, so a manifest claiming it must still fail,
    // now via the manifest's own schema validation rather than a query
    // param check.
    const { accessToken } = await tokenFor({ username: 'storage-category-uploader' });
    const zip = await simpleAssetZip('STORAGE_SHELF', { category: 'storage' });
    const response = await submit('', zip, { authorization: `Bearer ${accessToken}` });
    expect(response.statusCode).toBe(422);
  });
});

describe('POST /api/v1/assets — what a backup could not restore (#153)', () => {
  it('rejects two variants with the same id, even with PNGs of different sizes', async () => {
    const { accessToken } = await tokenFor({ username: 'duplicate-variant-uploader' });
    const zip = new JSZip();
    zip.file(
      'manifest.json',
      JSON.stringify({
        id: 'TWIN_DESK',
        name: 'Twin Desk',
        category: 'desks',
        type: 'group',
        groupType: 'rotation',
        members: [
          { type: 'asset', id: 'TWIN_DESK_FRONT', file: 'a.png', width: 16, height: 16, footprintW: 1, footprintH: 1, orientation: 'front' },
          { type: 'asset', id: 'TWIN_DESK_FRONT', file: 'b.png', width: 16, height: 32, footprintW: 1, footprintH: 2, orientation: 'side' },
        ],
      }),
    );
    zip.file('a.png', tinyPng(16, 16));
    zip.file('b.png', tinyPng(16, 32));

    const response = await submit('', await zip.generateAsync({ type: 'nodebuffer' }), {
      authorization: `Bearer ${accessToken}`,
    });
    expect(response.statusCode).toBe(422);
    expect(response.json<EnvelopeBody>().issues).toEqual([
      expect.objectContaining({ message: expect.stringContaining('"TWIN_DESK_FRONT"') as string }),
    ]);
    const lookup = await app.inject({ method: 'GET', url: '/api/v1/assets/TWIN_DESK' });
    expect(lookup.statusCode).toBe(404);
  });

  it(`accepts a name of ${MAX_ASSET_NAME_LENGTH} characters and rejects a longer one`, async () => {
    const { accessToken } = await tokenFor({ username: 'long-name-uploader' });
    const longest = await submit('', await simpleAssetZip('LONG_NAME', { name: 'n'.repeat(MAX_ASSET_NAME_LENGTH) }), {
      authorization: `Bearer ${accessToken}`,
    });
    expect(longest.statusCode).toBe(201);

    for (const name of ['n'.repeat(MAX_ASSET_NAME_LENGTH + 1), 'n'.repeat(70_000)]) {
      const response = await submit('', await simpleAssetZip('TOO_LONG_NAME', { name }), {
        authorization: `Bearer ${accessToken}`,
      });
      expect(response.statusCode).toBe(422);
      expect(response.json<EnvelopeBody>().issues).toEqual([
        expect.objectContaining({ path: '/name', message: expect.stringContaining(`at most ${MAX_ASSET_NAME_LENGTH}`) as string }),
      ]);
    }
    const pet = await submit('', await petZip('LONG_NAMED_PET', 'p'.repeat(MAX_ASSET_NAME_LENGTH + 1)), {
      authorization: `Bearer ${accessToken}`,
    });
    expect(pet.statusCode).toBe(422);
    expect(pet.json<EnvelopeBody>().issues?.[0]?.path).toBe('/name');
  });
});

describe('POST /api/v1/assets — X-Api-Key (bot-originated) uploads', () => {
  it('publishes and attributes to the given discordUserId, creating a stub user', async () => {
    const key = await mintApiKey('animator-bot');
    const response = await submit(
      'discordUserId=222222222222222222',
      await simpleAssetZip('BOT_CHAIR'),
      { 'x-api-key': key },
    );
    expect(response.statusCode).toBe(201);
    const body = response.json<PublicCustomAssetDetail>();
    expect(body.assetId).toBe('BOT_CHAIR');
    expect(body.author.discordId).toBe('222222222222222222');
  });

  it('rejects an unknown or malformed key', async () => {
    const response = await submit(
      'discordUserId=333333333333333333',
      await simpleAssetZip('BAD_KEY_CHAIR'),
      { 'x-api-key': 'not-a-real-key' },
    );
    expect(response.statusCode).toBe(401);
  });

  it('requires discordUserId alongside a valid API key', async () => {
    const key = await mintApiKey('animator-bot-no-discord-id');
    const response = await submit('', await simpleAssetZip('NO_DISCORD_ID'), {
      'x-api-key': key,
    });
    expect(response.statusCode).toBe(400);
  });

  it('rejects discordUserId on an ordinary web (Bearer) upload', async () => {
    const { accessToken } = await tokenFor({ username: 'confused-web-uploader' });
    const response = await submit(
      'discordUserId=444444444444444444',
      await simpleAssetZip('MIXED_AUTH_CHAIR'),
      { authorization: `Bearer ${accessToken}` },
    );
    expect(response.statusCode).toBe(400);
  });

  it('reuses the same stub user across two uploads by the same Discord id', async () => {
    const key = await mintApiKey('animator-bot-reuse');
    const first = await submit(
      'discordUserId=555555555555555555',
      await simpleAssetZip('REUSE_ONE'),
      { 'x-api-key': key },
    );
    const second = await submit(
      'discordUserId=555555555555555555',
      await simpleAssetZip('REUSE_TWO'),
      { 'x-api-key': key },
    );
    expect(first.json<PublicCustomAssetDetail>().author.discordId).toBe('555555555555555555');
    expect(second.json<PublicCustomAssetDetail>().author.discordId).toBe('555555555555555555');
  });
});
