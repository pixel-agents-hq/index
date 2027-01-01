/**
 * #151: everything users published survives an export and an import, through
 * the real routes, from one database into another.
 */

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { crc32 } from 'node:zlib';

import { bundledLayoutRevision } from '@pixel-index/layout-core';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import JSZip from 'jszip';
import { PNG } from 'pngjs';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import { syncBuiltinAssets } from '../assets/builtinSync.js';
import { signAccessToken } from '../auth/tokens.js';
import type { ApiConfig } from '../config.js';
import * as schema from '../db/schema.js';
import { createTestDatabase, type Harness } from '../db/test-support/harness.js';
import { buildServer } from '../server.js';
import { petZip, rotationAssetZip, simpleAssetZip } from '../test-support/assetZip.js';
import { testConfig } from '../test-support/config.js';
import { insertUser } from '../test-support/layouts.js';
import type { ImportReportBody } from './import.js';
import type { BackupManifest } from './manifest.js';

const ADMIN_ID = '100000000000000001';
const ANA = { discordId: '100000000000000002', username: 'ana' };
const BEN = { discordId: '100000000000000003', username: 'ben', guildNickname: 'Big Ben' };
const fakePool = { query: async () => ({ rows: [] }) };

interface Instance {
  app: FastifyInstance;
  config: ApiConfig;
  harness: Harness;
  admin: string;
}
const open: Instance[] = [];

async function token(config: ApiConfig, user: schema.User): Promise<string> {
  return signAccessToken({ sub: user.id, role: user.role }, config.sessionSecret, config.accessTokenTtlMs);
}

async function instance(): Promise<Instance> {
  const config = testConfig({
    writeRateLimit: { max: 1000, windowMs: 60_000 },
    rateLimit: { max: 1000, windowMs: 60_000 },
    discordAdminIds: [ADMIN_ID],
  });
  const harness = await createTestDatabase();
  const app = await buildServer({ config, pool: fakePool, db: harness.db });
  const admin = await insertUser(harness.db, { discordId: ADMIN_ID, username: 'admin', role: 'admin' });
  const created = { app, config, harness, admin: await token(config, admin) };
  open.push(created);
  return created;
}

let source: Instance;
let target: Instance;
beforeEach(async () => {
  // The renderer's POST /compose-character, naming a nameless profile after its file as upstream does.
  const row = Array.from({ length: 8 }, () => Array.from({ length: 32 }, () => Array.from({ length: 16 }, () => '#123456')));
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    const { config, fileName } = JSON.parse(init?.body as string) as { config: string; fileName: string };
    const profile = { name: fileName.replace(/\.json$/, ''), ...(JSON.parse(config) as object) };
    return new Response(JSON.stringify({ profile, sprites: { down: row, up: row, right: row } }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  source = await instance();
  target = await instance();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const { app, harness } of open.splice(0)) {
    await app.close();
    await harness.close();
  }
});

async function post(at: Instance, bearer: string, url: string, type: string, payload: Buffer | string): Promise<string> {
  const response = await at.app.inject({
    method: 'POST',
    url,
    payload,
    headers: { 'content-type': type, authorization: `Bearer ${bearer}` },
  });
  expect(response.statusCode, response.body).toBe(201);
  const body = response.json<{ assetId?: string; slug?: string; id?: string }>();
  return body.assetId ?? body.slug ?? body.id ?? '';
}

const uploadAsset = (at: Instance, bearer: string, zip: Buffer) =>
  post(at, bearer, '/api/v1/assets', 'application/zip', zip);
const publishTune = (at: Instance, bearer: string, code: string, title?: string) =>
  post(at, bearer, '/api/v1/soundtracks', 'application/json', JSON.stringify({ code, title }));

async function remove(at: Instance, url: string, bearer: string): Promise<void> {
  const response = await at.app.inject({ method: 'DELETE', url, headers: { authorization: `Bearer ${bearer}` } });
  expect(response.statusCode).toBe(204);
}

async function backup(at: Instance): Promise<Buffer> {
  const response = await at.app.inject({
    method: 'GET',
    url: '/api/v1/admin/backup',
    headers: { authorization: `Bearer ${at.admin}` },
  });
  expect(response.statusCode).toBe(200);
  return response.rawPayload;
}

function postBackup(at: Instance, payload: Buffer) {
  return at.app.inject({
    method: 'POST',
    url: '/api/v1/admin/backup/import?reason=restore',
    payload,
    headers: { 'content-type': 'application/zip', authorization: `Bearer ${at.admin}` },
  });
}

async function restore(at: Instance, payload: Buffer): Promise<ImportReportBody> {
  const response = await postBackup(at, payload);
  expect(response.statusCode, response.body).toBe(200);
  return response.json<ImportReportBody>();
}

const NOTHING = { created: 0, updated: 0, failed: [] };

/**
 * Every published row, without what legitimately differs between two
 * databases. For an asset that is also what only described the original
 * upload, which a backup does not have: the upload itself, the id it asked
 * for, and what its PNGs were called.
 */
async function published({ harness: { db } }: Instance) {
  const discordIds = new Map((await db.select().from(schema.users)).map((user) => [user.id, user.discordId]));
  const normalise = <T extends { authorUserId: string; updatedAt: Date }>({ authorUserId, updatedAt: _, ...row }: T) => ({
    ...row,
    author: discordIds.get(authorUserId),
  });
  const withoutId = <T extends { id: string }>({ id: _, ...row }: T) => row;
  return {
    layouts: (await db.select().from(schema.layouts).orderBy(schema.layouts.slug)).map(normalise).map(withoutId),
    assets: (await db.select().from(schema.customAssets).orderBy(schema.customAssets.assetId))
      .map(normalise)
      .map(withoutId)
      .map(({ rawZip: _raw, requestedAssetId: _requested, manifest, ...row }) => ({
        ...row,
        manifest: (manifest as { file?: string }[]).map(({ file: _file, ...leaf }) => leaf),
      })),
    // Their id is their public address, so it has to survive too.
    soundtracks: (await db.select().from(schema.soundtracks).orderBy(schema.soundtracks.code)).map(normalise),
  };
}

async function edit(payload: Buffer, change: (zip: JSZip) => unknown): Promise<Buffer> {
  const zip = await JSZip.loadAsync(payload);
  await change(zip);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function editJson(zip: JSZip, path: string, change: Record<string, unknown>): Promise<void> {
  const text = await zip.file(path)?.async('string');
  assert(text !== undefined, `zip is missing ${path}`);
  zip.file(path, JSON.stringify({ ...(JSON.parse(text) as object), ...change }));
}

const SECRET = 'not meant for publication';

/** Pixels that all differ, some see-through, and a text chunk as image editors leave behind. */
function paintedPng(width: number, height: number, seed = 0): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    png.data.set([(i + seed) % 256, (i * 7) % 256, (i * 13 + seed) % 256, [255, 128, 2, 0][i % 4] ?? 0], i * 4);
  }
  const bytes = PNG.sync.write(png);
  const typeAndText = Buffer.from(`tEXtComment\0${SECRET}`);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(typeAndText.length - 4);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndText));
  const afterHeader = 8 + 25;
  return Buffer.concat([bytes.subarray(0, afterHeader), length, typeAndText, crc, bytes.subarray(afterHeader)]);
}

/** An upload with everything a backup must not pass on: a stray file, an unknown manifest field, PNG text. */
async function untidyZip(manifest: Record<string, unknown>, pngs: Record<string, Buffer>): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({ ...manifest, comment: SECRET }));
  for (const [name, png] of Object.entries(pngs)) zip.file(name, png);
  zip.file('notes.txt', SECRET);
  return zip.generateAsync({ type: 'nodebuffer', comment: SECRET });
}

const leaf = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'asset', id, file: `${id.toLowerCase()}.png`, width: 16, height: 32, footprintW: 1, footprintH: 2, ...extra,
});

/** Furniture using everything a manifest can say: nested groups, states, animations, mirroring. */
async function furnitureZip(id: string, root: Record<string, unknown>, leafIds: string[]): Promise<Buffer> {
  const pngs = leafIds.map((leafId, n) => [`${leafId.toLowerCase()}.png`, paintedPng(16, 32, n * 50)] as const);
  return untidyZip(
    { id, name: id, category: 'desks', canPlaceOnWalls: true, canPlaceOnSurfaces: true, backgroundTiles: 1, type: 'group', ...root },
    Object.fromEntries(pngs),
  );
}

/** Built like upstream's own PC. */
const pcZip = (id: string) =>
  furnitureZip(
    id,
    {
      groupType: 'rotation',
      rotationScheme: '3-way-mirror',
      members: [
        {
          type: 'group', groupType: 'state', orientation: 'front', members: [
            { type: 'group', groupType: 'animation', state: 'on', members: [0, 1, 2].map((frame) => leaf(`${id}_ON_${frame}`, { frame })) },
            leaf(`${id}_OFF`, { state: 'off' }),
          ],
        },
        leaf(`${id}_BACK`, { orientation: 'back' }),
        leaf(`${id}_SIDE`, { orientation: 'side', mirrorSide: true }),
      ],
    },
    [`${id}_ON_0`, `${id}_ON_1`, `${id}_ON_2`, `${id}_OFF`, `${id}_BACK`, `${id}_SIDE`],
  );

/** Two animations whose members, not their groups, say where they face, and a still between their frames. */
const fanZip = (id: string) =>
  furnitureZip(
    id,
    {
      members: [
        { type: 'group', groupType: 'animation', members: [1, 0].map((frame) => leaf(`${id}_A${frame}`, { frame, orientation: 'front' })) },
        leaf(`${id}_STILL`),
        { type: 'group', groupType: 'animation', orientation: 'front', members: [0, 1].map((frame) => leaf(`${id}_B${frame}`, { frame })) },
        { type: 'group', groupType: 'rotation', rotationScheme: '2-way', members: [leaf(`${id}_SIDE`, { orientation: 'side' })] },
      ],
    },
    [`${id}_A0`, `${id}_A1`, `${id}_STILL`, `${id}_B0`, `${id}_B1`, `${id}_SIDE`],
  );

/** A group of one, which is not the same as no group: it has a state, and an id of its own. */
const lampZip = (id: string) =>
  furnitureZip(id, { members: [leaf(`${id}_LIT`, { state: 'on', orientation: 'left' })] }, [`${id}_LIT`]);

/** Two authors' layout, one asset of each kind and more, and soundtracks, published long ago. */
async function publishEverything(at: Instance): Promise<{ ana: string; ben: string; tune: string }> {
  const ana = await token(at.config, await insertUser(at.harness.db, ANA));
  const ben = await token(at.config, await insertUser(at.harness.db, BEN));
  await post(at, ana, '/api/v1/layouts?title=My%20Office&tags=cosy', 'application/json', JSON.stringify({
    version: 1,
    layoutRevision: bundledLayoutRevision(),
    cols: 4,
    rows: 4,
    tiles: Array(16).fill(0),
    furniture: [],
  }));
  await uploadAsset(at, ana, await simpleAssetZip('MY_CHAIR'));
  // Takes the suffixed id MY_CHAIR_2: its own manifest still says MY_CHAIR.
  await uploadAsset(at, ben, await rotationAssetZip('MY_CHAIR'));
  await uploadAsset(at, ana, await untidyZip({ id: 'MY_HERO', name: 'My Hero' }, { 'hero.png': paintedPng(128, 96) }));
  await uploadAsset(at, ben, await untidyZip({ id: 'MY_CAT', name: 'Test Pet' }, { 'cat.png': paintedPng(96, 96) }));
  await uploadAsset(at, ana, await pcZip('MY_PC'));
  // Suffixed, so every variant and animation is renamed with it.
  await uploadAsset(at, ben, await pcZip('MY_PC'));
  await uploadAsset(at, ana, await fanZip('MY_FAN'));
  await uploadAsset(at, ana, await lampZip('MY_LAMP'));
  // A profile without a name of its own, so the file name decides the name and id.
  await post(at, ben, '/api/v1/assets?fileName=Night%20Owl.json', 'application/json', '{"body":"flat","edits":{"1":"#fff"}}');
  const tune = await publishTune(at, ana, 'TOWN-5-8F3A21C0', 'Standup');
  await publishTune(at, ben, 'RAIN-1-00000001');

  const { db } = at.harness;
  await db.update(schema.layouts).set({ createdAt: new Date('2026-01-02T03:04:05.678Z') });
  await db.update(schema.customAssets).set({ createdAt: new Date('2026-02-03T04:05:06.789Z') });
  await db.update(schema.soundtracks).set({ createdAt: new Date('2026-03-04T05:06:07.890Z') });
  return { ana, ben, tune };
}

describe('a backup of everything users published', () => {
  it('restores layouts, assets and soundtracks into an empty database, and again', async () => {
    await publishEverything(source);
    const zip = await backup(source);

    const files = await JSZip.loadAsync(zip);
    const manifest = JSON.parse((await files.file('manifest.json')?.async('string')) ?? '') as BackupManifest;
    expect(manifest).toMatchObject({ schemaVersion: 2, count: 1, assets: 9, soundtracks: 2 });

    expect(await restore(target, zip)).toEqual({
      schemaVersion: 2,
      created: 1,
      updated: 0,
      failed: [],
      assets: { created: 9, updated: 0, failed: [] },
      soundtracks: { created: 2, updated: 0, failed: [] },
    });
    const original = await published(source);
    expect(original.assets.map((asset) => asset.assetId)).toEqual([
      'MY_CAT', 'MY_CHAIR', 'MY_CHAIR_2', 'MY_FAN', 'MY_HERO', 'MY_LAMP', 'MY_PC', 'MY_PC_2', 'NIGHT_OWL',
    ]);
    expect(await published(target)).toEqual(original);

    expect(await restore(target, zip)).toMatchObject({
      created: 0,
      updated: 1,
      failed: [],
      assets: { created: 0, updated: 9, failed: [] },
      soundtracks: { created: 0, updated: 2, failed: [] },
    });
    expect(await published(target)).toEqual(original);

    const actions = await target.harness.db.select().from(schema.moderationActions);
    expect(actions.map(({ action, targetType, reason }) => [action, targetType, reason].join(' ')).sort()).toEqual([
      ...Array<string>(18).fill('layout.import asset restore'),
      ...Array<string>(2).fill('layout.import layout restore'),
      ...Array<string>(4).fill('layout.import soundtrack restore'),
    ]);
  });

  it('holds neither deleted nor built-in entries, and nothing about an author but the public credit', async () => {
    const { ana, tune } = await publishEverything(source);
    await syncBuiltinAssets(source.harness.db, source.config.upstreamDir, []);
    await remove(source, '/api/v1/assets/MY_CHAIR', ana);
    await remove(source, `/api/v1/soundtracks/${tune}`, ana);

    const zip = await JSZip.loadAsync(await backup(source));
    const paths = Object.values(zip.files).filter((file) => !file.dir).map((file) => file.name);
    expect(paths.filter((path) => path.startsWith('_assets/')).sort()).toEqual([
      ...['MY_CAT', 'MY_CHAIR_2', 'MY_FAN', 'MY_HERO', 'MY_LAMP', 'MY_PC', 'MY_PC_2'].flatMap((id) => [
        `_assets/${id}/meta.json`,
        `_assets/${id}/upload.zip`,
      ]),
      '_assets/NIGHT_OWL/meta.json',
      '_assets/NIGHT_OWL/upload.json',
    ]);
    expect(paths.filter((path) => path.startsWith('_soundtracks/'))).toHaveLength(1);
    expect(JSON.parse((await zip.file('_assets/MY_CAT/meta.json')?.async('string')) ?? '')).toEqual({
      name: 'Test Pet',
      author: 'Big Ben',
      authorDiscordId: BEN.discordId,
      createdAt: '2026-02-03T04:05:06.789Z',
    });
  });

  it('passes on nothing of an upload that the site does not show', async () => {
    await publishEverything(source);
    const uploads = await source.harness.db.select().from(schema.customAssets);
    const original = await JSZip.loadAsync(uploads.find((asset) => asset.assetId === 'MY_PC')?.rawZip ?? '');
    expect(Object.keys(original.files)).toContain('notes.txt');

    /** Every file in a zip, and in the zips inside it. */
    const unpack = async (bytes: Buffer): Promise<[string, Buffer][]> => {
      expect(bytes.includes(SECRET)).toBe(false); // as a zip comment
      const zip = await JSZip.loadAsync(bytes);
      const files: [string, Buffer][] = [];
      for (const file of Object.values(zip.files)) {
        if (file.dir) continue;
        const content = await file.async('nodebuffer');
        files.push([file.name, content], ...(file.name.endsWith('.zip') ? await unpack(content) : []));
      }
      return files;
    };
    const files = await unpack(await backup(source));
    expect(files.filter(([name]) => name.endsWith('.png')).length).toBeGreaterThan(20);
    for (const [name, content] of files) {
      expect(name).toMatch(/\.(json|png|zip)$/);
      expect(content.includes(SECRET), name).toBe(false);
      expect(content.includes('tEXt'), name).toBe(false);
    }
  });

  it('exports more assets than fit on one page', async () => {
    const ana = await token(source.config, await insertUser(source.harness.db, ANA));
    for (let n = 0; n < 11; n++) await uploadAsset(source, ana, await simpleAssetZip(`CHAIR_${n}`));
    expect((await restore(target, await backup(source))).assets).toEqual({ created: 11, updated: 0, failed: [] });
  });
});

async function manifestOf(payload: Buffer): Promise<BackupManifest> {
  return JSON.parse((await (await JSZip.loadAsync(payload)).file('manifest.json')?.async('string')) ?? '') as BackupManifest;
}

describe('a backup that cannot hold everything', () => {
  it('leaves out the assets that do not fit, however early they were published, and never anything else', async () => {
    const { ana } = await publishEverything(source);
    // Noise, so about 4 bytes a pixel; nothing else here comes near it.
    const noise = new PNG({ width: 128, height: 128 });
    noise.data = randomBytes(noise.data.length);
    const big = (id: string) =>
      untidyZip(
        { id, name: id, category: 'decor', type: 'asset', file: 'a.png', width: 128, height: 128, footprintW: 1, footprintH: 1 },
        { 'a.png': PNG.sync.write(noise) },
      );
    await uploadAsset(source, ana, await big('BIG_1'));
    await uploadAsset(source, ana, await big('BIG_2'));
    await source.harness.db
      .update(schema.customAssets)
      .set({ id: '00000000-0000-4000-8000-000000000000' })
      .where(eq(schema.customAssets.assetId, 'BIG_1'));

    source.config.maxBackupBytes = 60_000;
    const zip = await backup(source);
    const manifest = await manifestOf(zip);
    expect(manifest).toMatchObject({ count: 1, assets: 9, soundtracks: 2, failedAssets: [] });
    expect(manifest.omittedAssets?.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      ['BIG_1', 'BIG_2'].map((id) => ({ id, reason: 'the backup is full (MAX_BACKUP_BYTES)' })),
    );
    // What is there is a normal backup.
    expect((await restore(target, zip)).assets).toEqual({ created: 9, updated: 0, failed: [] });

    source.config.maxBackupBytes = 0;
    expect(await manifestOf(await backup(source))).toMatchObject({ count: 1, assets: 0, soundtracks: 2 });
  });

  it('does not even load an asset with too many pixels, and stops when time is up', async () => {
    await publishEverything(source);
    source.config.maxBackupAssetPixels = 16 * 32 * 6 - 1;
    const manifest = await manifestOf(await backup(source));
    expect(manifest.omittedAssets?.map(({ id }) => id).sort()).toEqual(['MY_CAT', 'MY_FAN', 'MY_HERO', 'MY_PC', 'MY_PC_2', 'NIGHT_OWL']);
    expect(manifest.omittedAssets?.[0]?.reason).toContain('MAX_BACKUP_ASSET_PIXELS');
    expect(manifest.assets).toBe(3);

    source.config.backupAssetTimeMs = 0;
    const late = await manifestOf(await backup(source));
    expect(late).toMatchObject({ count: 1, assets: 0, soundtracks: 2 });
    expect(late.omittedAssets).toHaveLength(9);
    expect(late.omittedAssets?.[0]?.reason).toContain('BACKUP_ASSET_TIME_MS');
  });

  it('names the assets that are damaged in the database, and saves the rest', async () => {
    await publishEverything(source);
    const damage = (assetId: string, columns: Partial<schema.NewCustomAsset>) =>
      source.harness.db.update(schema.customAssets).set(columns).where(eq(schema.customAssets.assetId, assetId));
    await damage('MY_CHAIR', { manifest: [] });
    await damage('MY_LAMP', { manifest: {} });
    await damage('MY_CAT', { sprites: {} });
    await damage('MY_HERO', { sprites: { MY_HERO: {} } });
    const { MY_PC_BACK: _lost, ...sprites } = (
      await source.harness.db.select().from(schema.customAssets).where(eq(schema.customAssets.assetId, 'MY_PC'))
    )[0]?.sprites as Record<string, unknown>;
    await damage('MY_PC', { sprites });

    const zip = await backup(source);
    const manifest = await manifestOf(zip);
    expect(manifest).toMatchObject({ count: 1, assets: 4, soundtracks: 2, omittedAssets: [] });
    expect(manifest.failedAssets?.map(({ id }) => id).sort()).toEqual(['MY_CAT', 'MY_CHAIR', 'MY_HERO', 'MY_LAMP', 'MY_PC']);
    expect(manifest.failedAssets).toContainEqual({ id: 'MY_PC', reason: 'the sprite of MY_PC_BACK is missing' });
    expect((await restore(target, zip)).assets).toEqual({ created: 4, updated: 0, failed: [] });
  });
});

describe('one backup at a time', () => {
  const KEY = 'k'.repeat(32);
  const headers = { 'x-backup-api-key': KEY };
  const request = () => source.app.inject({ method: 'GET', url: '/api/v1/admin/backup', headers });
  beforeEach(() => {
    source.config.backupApiKey = KEY;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers a second one with a 409, and the next one normally', async () => {
    const both = await Promise.all([request(), request()]);
    expect(both.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect((await request()).statusCode).toBe(200);
  });

  it('is free again after an error', async () => {
    vi.spyOn(source.harness.client, 'query').mockRejectedValueOnce(new Error('connection lost'));
    expect((await request()).statusCode).toBe(500);
    expect((await request()).statusCode).toBe(200);
  });

  /** Starts a backup, and lets the client leave while the API waits for the database. */
  async function leaveDuring(headers: Record<string, string>): Promise<() => void> {
    let resume: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => (resume = resolve));
    const { client } = source.harness;
    const query = client.query.bind(client);
    const spy = vi.spyOn(client, 'query').mockImplementation(async (...args) => {
      await paused;
      return query(...args);
    });
    const closed = new Promise<void>((resolve) =>
      source.app.server.once('request', (_request, response) => response.once('close', resolve)),
    );

    const address = await source.app.listen({ port: 0, host: '127.0.0.1' });
    const leaving = http.get(`${address}/api/v1/admin/backup`, { headers });
    leaving.on('error', () => undefined);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    leaving.destroy();
    await closed;
    return resume;
  }
  const isFreeAgain = () =>
    vi.waitFor(async () => expect((await request()).statusCode).toBe(200), { timeout: 10_000, interval: 50 });

  it('is free again after the client left, but not before the work has stopped', async () => {
    await publishEverything(source);
    const resume = await leaveDuring(headers);
    expect((await request()).statusCode).toBe(409);
    resume();
    await isFreeAgain();
  });

  it('is not taken by a client that left while it was being authenticated', async () => {
    const resume = await leaveDuring({ authorization: `Bearer ${source.admin}` });
    resume();
    await isFreeAgain();
  });
});

describe('importing over existing entries', () => {
  it('keeps the original upload of an asset that is still the same, and replaces it otherwise', async () => {
    await publishEverything(source);
    const { db } = source.harness;
    const rows = async () =>
      new Map((await db.select().from(schema.customAssets)).map((row) => [row.assetId, { ...row, rawZip: Buffer.from(row.rawZip) }]));
    const before = await rows();
    const zip = await backup(source);

    expect((await restore(source, zip)).assets).toEqual({ created: 0, updated: 9, failed: [] });
    expect(await rows()).toEqual(before);
    expect(before.get('MY_PC_2')?.requestedAssetId).toBe('MY_PC');

    const chair = before.get('MY_CHAIR_2');
    const sprites = structuredClone(chair?.sprites) as Record<string, string[][]>;
    (sprites.MY_CHAIR_2_FRONT?.[0] ?? [])[0] = '#123456';
    await db.update(schema.customAssets).set({ sprites }).where(eq(schema.customAssets.assetId, 'MY_CHAIR_2'));
    await restore(source, zip);
    const after = (await rows()).get('MY_CHAIR_2');
    expect(after?.sprites).toEqual(chair?.sprites);
    expect(after?.requestedAssetId).toBe('MY_CHAIR_2');
    expect(after?.rawZip.equals(chair?.rawZip ?? Buffer.alloc(0))).toBe(false);
  });

  it('brings back what was deleted since, and updates a tune that was published again', async () => {
    const { ana, ben, tune } = await publishEverything(source);
    const zip = await backup(source);
    const original = await published(source);
    await remove(source, '/api/v1/assets/MY_HERO', ana);
    await remove(source, `/api/v1/soundtracks/${tune}`, ana);
    expect((await restore(source, zip)).failed).toEqual([]);
    expect(await published(source)).toEqual(original);

    await remove(source, `/api/v1/soundtracks/${tune}`, ana);
    const again = await publishTune(source, ana, 'TOWN-5-8F3A21C0', 'New title');
    // The same tune by someone else is a different entry, and stays.
    const bens = await publishTune(source, ben, 'TOWN-5-8F3A21C0', 'Mine');
    expect((await restore(source, zip)).soundtracks).toEqual({ created: 0, updated: 2, failed: [] });
    const rows = new Map((await source.harness.db.select().from(schema.soundtracks)).map((row) => [row.id, row]));
    expect(rows.get(tune)?.deletedAt).not.toBeNull();
    expect(rows.get(again)).toMatchObject({ title: 'Standup', deletedAt: null });
    expect(rows.get(bens)).toMatchObject({ title: 'Mine', deletedAt: null });
  });

  it('leaves an id alone that now belongs to someone else or to a built-in asset', async () => {
    const { tune } = await publishEverything(source);
    const zip = await backup(source);
    const cleo = await insertUser(target.harness.db, { discordId: '100000000000000004', username: 'cleo' });
    await uploadAsset(target, await token(target.config, cleo), await simpleAssetZip('MY_CAT', { name: 'Not a cat' }));
    await target.harness.db
      .insert(schema.soundtracks)
      .values({ id: tune, code: 'LAB-0-00000001', mood: 'lab', authorUserId: cleo.id });
    const usersBefore = (await target.harness.db.select().from(schema.users)).length;

    const withChair = (id: string) =>
      edit(zip, async (files) => {
        for (const { name } of files.folder('_assets')?.filter((path) => !path.startsWith('MY_CAT/')) ?? []) files.remove(name);
        files.file(`_assets/${id}/upload.zip`, await simpleAssetZip(id));
        files.file(`_assets/${id}/meta.json`, JSON.stringify({ name: 'x', author: 'x', authorDiscordId: '100000000000000009' }));
      });
    const conflicts = (builtin: string) => ({
      ...NOTHING,
      failed: [
        { id: builtin, reason: 'this id now belongs to a built-in asset' },
        { id: 'MY_CAT', reason: 'this id belongs to another author here' },
      ],
    });
    // Known from the pinned upstream alone, and then from a synced row.
    const report = await restore(target, await withChair('BIN'));
    expect(report.assets).toEqual(conflicts('BIN'));
    await syncBuiltinAssets(target.harness.db, target.config.upstreamDir, []);
    expect((await restore(target, await withChair('DESK'))).assets).toEqual(conflicts('DESK'));
    expect(report.soundtracks).toMatchObject({
      created: 1,
      failed: [{ id: tune, reason: 'this id belongs to another soundtrack here' }],
    });
    const [cat] = await target.harness.db.select().from(schema.customAssets).where(eq(schema.customAssets.assetId, 'MY_CAT'));
    expect(cat).toMatchObject({ name: 'Not a cat', authorUserId: cleo.id });
    // A rejected entry leaves no account behind for its author: only Ana (the layout) and Ben (a tune) are new.
    expect(await target.harness.db.select().from(schema.users)).toHaveLength(usersBefore + 2);
  });
});

describe('importing entries that are not valid', () => {
  it('reports each one and imports the rest', async () => {
    const { tune } = await publishEverything(source);
    target.config.maxAssetZipBytes = 100_000;
    const zip = await edit(await backup(source), async (files) => {
      await editJson(files, '_assets/MY_CHAIR/meta.json', { createdAt: 'yesterday' });
      // A zip bomb: a few kilobytes here, five megabytes unpacked.
      files.file('_assets/MY_HERO/upload.zip', Buffer.alloc(5_000_000));
      files.file('_assets/MY_CAT/upload.zip', await petZip('OTHER_CAT'));
      files.file('_assets/NIGHT_OWL/upload.json', '{"roster":[]}');
      files.file('_assets/NO_META/upload.zip', await petZip('NO_META'));
      files.file('_assets/lower/meta.json', '{}');
      await editJson(files, `_soundtracks/${tune}.json`, { code: 'POLKA-5-8F3A21C0' });
      files.file('_soundtracks/broken.json', 'not json');
    });

    const report = await restore(target, zip);
    expect(report).toMatchObject({ created: 1, failed: [] });
    expect(report.assets).toMatchObject({ created: 5, updated: 0 });
    expect(Object.fromEntries(report.assets.failed.map(({ id, reason }) => [id, reason]))).toEqual({
      MY_CAT: 'the upload belongs to a different asset id',
      MY_CHAIR: expect.stringContaining('date-time') as string,
      MY_HERO: '_assets/MY_HERO/upload.zip is larger than 100000 bytes',
      NIGHT_OWL: expect.stringContaining('roster') as string,
      NO_META: 'missing _assets/NO_META/meta.json',
      lower: 'not a valid asset id',
    });
    expect(report.soundtracks).toMatchObject({ created: 1, updated: 0 });
    expect(report.soundtracks.failed).toEqual(
      expect.arrayContaining([
        { id: 'broken', reason: '_soundtracks/broken.json is not valid JSON' },
        { id: tune, reason: expect.stringContaining('/code') as string },
      ]),
    );
    expect(report.soundtracks.failed).toHaveLength(2);
  });

  it('keeps the date a row has when the backup has none, and rejects an impossible one', async () => {
    await publishEverything(source);
    const zip = await backup(source);
    const slug = Object.keys((await JSZip.loadAsync(zip)).files).find((path) => path.endsWith('/layout.json'))?.split('/')[0] ?? '';
    const withDate = (createdAt: string | undefined) =>
      edit(zip, async (files) => {
        await editJson(files, `${slug}/meta.json`, { createdAt });
        await editJson(files, '_assets/MY_CAT/meta.json', { createdAt });
      });
    const dates = async () => {
      const { layouts, assets } = await published(target);
      return [layouts[0]?.createdAt, assets.find((asset) => asset.assetId === 'MY_CAT')?.createdAt];
    };

    const before = Date.now();
    await restore(target, await withDate(undefined));
    for (const date of await dates()) expect(date?.getTime()).toBeGreaterThanOrEqual(before);
    await restore(target, zip);
    const original = [new Date('2026-01-02T03:04:05.678Z'), new Date('2026-02-03T04:05:06.789Z')];
    expect(await dates()).toEqual(original);
    await restore(target, await withDate(undefined));
    expect(await dates()).toEqual(original);

    // Both pass the schema's date-time format.
    for (const impossible of ['0000-01-01T00:00:00Z', '9999-01-01T00:00:00Z']) {
      const report = await restore(target, await withDate(impossible));
      expect(report.failed).toMatchObject([{ slug, reason: expect.stringContaining('/createdAt') as string }]);
      expect(report.assets.failed).toMatchObject([{ id: 'MY_CAT', reason: expect.stringContaining('/createdAt') as string }]);
    }
    expect(await dates()).toEqual(original);
  });
});

describe('a damaged backup (#153)', () => {
  /** Where an entry's data starts in a zip: after its local header, which is where its name first appears. */
  function dataOffset(zip: Buffer, path: string): number {
    const name = zip.indexOf(path);
    const header = name - 30;
    expect(zip.readUInt32LE(header)).toBe(0x04034b50);
    return name + path.length + zip.readUInt16LE(header + 28);
  }

  it('reports an entry whose bytes changed, though they still read as valid content, and imports the rest', async () => {
    await publishEverything(source);
    const original = await backup(source);
    const slug = Object.keys((await JSZip.loadAsync(original)).files).find((path) => path.endsWith('/layout.json'))?.split('/')[0] ?? '';
    // Stored, not deflated, so one changed byte is one changed letter of the title.
    const stored = await (await JSZip.loadAsync(original)).generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    const title = stored.indexOf('My Office', dataOffset(stored, `${slug}/meta.json`));
    expect(title).toBeGreaterThan(0);
    stored[title + 3] = 'W'.charCodeAt(0);

    const report = await restore(target, stored);
    expect(report.failed).toEqual([{ slug, reason: `${slug}/meta.json is damaged: its CRC does not match its content` }]);
    expect(report.assets).toMatchObject({ failed: [] });
    expect((await published(target)).layouts).toEqual([]);
  });

  it('reports an entry whose compressed data is damaged', async () => {
    await publishEverything(source);
    const zip = await backup(source);
    const path = '_assets/MY_HERO/upload.zip';
    const data = dataOffset(zip, path);
    for (let i = data + 20; i < data + 60; i += 1) zip[i] = (zip[i] ?? 0) ^ 0xff;

    const report = await restore(target, zip);
    expect(report).toMatchObject({ created: 1, failed: [] });
    expect(report.assets.failed).toEqual([{ id: 'MY_HERO', reason: expect.stringMatching(/^_assets\/MY_HERO\/upload\.zip is damaged/) as string }]);
  });
});

describe('the version of a backup', () => {
  it('still imports version 1, which has layouts only', async () => {
    await publishEverything(source);
    const old = await edit(await backup(source), (files) => {
      files.remove('_assets').remove('_soundtracks');
      files.file('manifest.json', JSON.stringify({ schemaVersion: 1, generatedAt: '2026-12-21T00:00:00.000Z', count: 1 }));
    });
    expect(await restore(target, old)).toEqual({
      schemaVersion: 2,
      ...NOTHING,
      created: 1,
      assets: NOTHING,
      soundtracks: NOTHING,
    });
  });

  it.each([
    ['a newer version', '{"schemaVersion":3}', 'Update the API first'],
    ['no version', '{}', 'does not say'],
    ['a broken manifest', 'nope', 'does not say'],
  ])('refuses %s before importing anything', async (_label, manifest, message) => {
    await publishEverything(source);
    const response = await postBackup(
      target,
      await edit(await backup(source), (files) => files.file('manifest.json', manifest)),
    );
    expect(response.statusCode).toBe(400);
    expect(response.json<{ message: string }>().message).toContain(message);
    expect(await published(target)).toEqual({ layouts: [], assets: [], soundtracks: [] });
  });
});
