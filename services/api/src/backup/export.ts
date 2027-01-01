/**
 * `GET /api/v1/admin/backup` — a zip of every non-deleted layout, mirroring
 * `seed/`'s own `<slug>/{layout.json,meta.json}` shape (#63), and every
 * non-deleted custom asset and soundtrack (#151). manifest.ts has the format.
 * Built-in assets are left out: the API recreates them at boot.
 *
 * Deliberately NOT the same route as `GET /api/v1/export/layouts.ndjson`
 * (export.ts): that one is public, unauthenticated, and public-visibility-
 * only by design (#26's vendor-update gate, which has no business seeing
 * hidden content). This one exists specifically because `hidden` layouts
 * need backing up too, which is not something a public, unauthenticated
 * route can ever serve.
 *
 * **Two independent ways in.** The ordinary human path is the same
 * Discord-session admin check every other `/admin/*` route uses
 * (`requireCapability`). Alongside it, the scheduled `backup.yml` workflow
 * authenticates with a static, non-rotating shared secret sent as
 * `X-Backup-Api-Key` and compared against `config.backupApiKey` — see
 * config.ts's doc comment for why this is a plain env-configured secret
 * (the same pattern as `sessionSecret`/`discordClientSecret`) rather than a
 * database-backed credential with rotation or revocation state: an earlier
 * version of this workflow reused a real admin's Discord refresh token,
 * which rotates on every use and had no fast revoke path short of kicking
 * the underlying Discord account. This key has neither problem, at the cost
 * of a real one of its own — rotating it means generating a new value and
 * redeploying both the API and the GitHub secret, not clicking a button —
 * and it is deliberately scoped to this one read-only route: `POST
 * /api/v1/admin/backup/import` (import.ts) never reads this header, so a
 * leaked key can read a backup but can never moderate, delete, or overwrite
 * a single layout.
 *
 * **What may go in.** The scheduled workflow stores this zip as an artifact of
 * a public repository, so beyond hidden layouts it holds nothing the site does
 * not show. Authors are credited with the name and Discord id the site shows.
 * Assets go in as rebuilt files, the same ones the download route serves, and
 * never as `rawZip`: that is the original upload, and may hold stray files or
 * PNG metadata its author never meant to publish.
 *
 * Buffered, not streamed: JSZip has to hold the whole archive to produce a
 * single `generateAsync()` result, and at today's scale (an admin-only route,
 * not the public index) that is a fine trade for the simplicity of "one zip,
 * one response". If the index grows large enough for this to matter, the fix
 * is a streaming zip writer piped straight to the response — worth doing
 * later, not worth the complexity now.
 *
 * **Bounded, because members decide how big it gets.** A rebuilt asset can be
 * many times its upload, so a handful of uploads could otherwise exhaust the
 * memory of a 512 MiB container and end every daily backup, layouts included.
 * Layouts and soundtracks go in first and always. Assets follow, smallest
 * first, so that big ones are what gets left out once `maxBackupBytes`,
 * `maxBackupAssetPixels` or `backupAssetTimeMs` is reached. What is left out,
 * or cannot be rebuilt, is named in the manifest. Only one export runs at a
 * time. Rows are paged in, and sprites one asset at a time (#138).
 */

import type { LayoutMeta } from '@pixel-index/layout-core';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import JSZip from 'jszip';

import { buildAssetUpload } from '../assets/exportZip.js';
import { assetAuthor } from '../assets/serialize.js';
import { requireCapability } from '../auth/capability.js';
import { constantTimeEqual } from '../auth/tokens.js';
import type { ApiConfig } from '../config.js';
import type { AnyDatabase } from '../db/client.js';
import * as schema from '../db/schema.js';
import { ApiError } from '../errors.js';
import { authorsForLayouts, streamBackupLayouts, tagsForLayouts } from '../layouts/query.js';
import { publicAuthor } from '../layouts/serialize.js';
import type { AssetBackupMeta, SoundtrackBackup } from './importAssets.js';
import { BACKUP_SCHEMA_VERSION, type BackupManifest, type MissingAsset } from './manifest.js';

/**
 * The header a machine credential asserts on this route (#63). Deliberately
 * a name of its own, never `Authorization` — that header stays exclusively
 * for the human Discord-session bearer token, so the two auth methods can
 * never be confused for one another mid-request.
 */
const BACKUP_API_KEY_HEADER = 'x-backup-api-key';

export interface BackupExportRoutesDeps {
  config: ApiConfig;
  db: AnyDatabase;
}

/** How many rows are paged in — and how many authors/tags are batch-fetched — at a time. */
const BATCH_SIZE = 200;
/** Assets without their sprites; a character profile makes a row up to 256 KB. */
const ASSET_BATCH_SIZE = 50;

/** The zip so far, and how much content it holds in memory. */
interface Archive {
  zip: JSZip;
  bytes: number;
}

function put(archive: Archive, path: string, content: string | Buffer, options?: JSZip.JSZipFileOptions): void {
  archive.zip.file(path, content, options);
  archive.bytes += Buffer.byteLength(content);
}

/** One layout row → the `meta.json` this backup ships beside its `layout.json`. */
function toBackupMeta(layout: schema.Layout, author: schema.User | null, tags: string[]): LayoutMeta {
  const credited = publicAuthor(layout, author);
  return {
    title: layout.title,
    author: credited.displayName,
    // `credited.discordId` is already `null` for the same "unlinked legacy
    // credit" case meta.schema.json's `authorDiscordId` has to stay absent
    // for — see publicAuthor() for that rule.
    ...(credited.discordId ? { authorDiscordId: credited.discordId } : {}),
    description: layout.description,
    ...(tags.length > 0 ? { tags } : {}),
    // `streamBackupLayouts` only ever yields `public`/`hidden` rows, but the
    // column type is wider — this is what says so without an unsafe cast.
    visibility: layout.visibility === 'hidden' ? 'hidden' : 'public',
    createdAt: layout.createdAt.toISOString(),
  };
}

async function addLayouts(archive: Archive, db: AnyDatabase): Promise<number> {
  let batch: schema.Layout[] = [];
  let count = 0;

  const flush = async () => {
    if (batch.length === 0) return;
    const [authors, tagsByLayout] = await Promise.all([
      authorsForLayouts(db, batch.map((row) => row.authorUserId)),
      tagsForLayouts(db, batch.map((row) => row.id)),
    ]);
    for (const row of batch) {
      put(archive, `${row.slug}/layout.json`, row.raw);
      put(
        archive,
        `${row.slug}/meta.json`,
        JSON.stringify(
          toBackupMeta(row, authors.get(row.authorUserId) ?? null, tagsByLayout.get(row.id) ?? []),
          null,
          2,
        ),
      );
    }
    count += batch.length;
    batch = [];
  };

  for await (const row of streamBackupLayouts(db, BATCH_SIZE)) {
    batch.push(row);
    if (batch.length >= BATCH_SIZE) await flush();
  }
  await flush();

  return count;
}

/** Who made it, as the site credits them, and when. */
function credit(row: { authorUserId: string; createdAt: Date }, authors: Map<string, schema.User>) {
  const author = assetAuthor(authors.get(row.authorUserId) ?? null);
  return {
    author: author.displayName,
    // Only system users lack one, and they publish neither assets nor soundtracks.
    authorDiscordId: author.discordId ?? '',
    createdAt: row.createdAt.toISOString(),
  };
}

/** Runs `add` over a whole table in id order, a page at a time; returns how many rows there were. */
async function forEachPage<Row extends { id: string; authorUserId: string }>(
  db: AnyDatabase,
  pageSize: number,
  fetchPage: (after: string | undefined) => Promise<Row[]>,
  add: (row: Row, authors: Map<string, schema.User>) => void,
): Promise<number> {
  let count = 0;
  let after: string | undefined;
  for (;;) {
    const page = await fetchPage(after);
    const authors = await authorsForLayouts(db, page.map((row) => row.authorUserId));
    for (const row of page) add(row, authors);
    count += page.length;
    after = page.at(-1)?.id;
    if (page.length < pageSize) return count;
  }
}

/** How many pixels an asset has to be decoded into, going by its manifest. 0 if that is damaged. */
function pixelCount(manifest: unknown): number {
  if (!Array.isArray(manifest)) return 0;
  const count = (manifest as ({ width?: number; height?: number } | null)[]).reduce(
    (sum, leaf) => sum + Number(leaf?.width) * Number(leaf?.height),
    0,
  );
  return Number.isFinite(count) ? count : 0;
}

interface AssetsResult {
  saved: number;
  omitted: MissingAsset[];
  failed: MissingAsset[];
}

async function addAssets(
  archive: Archive,
  db: AnyDatabase,
  config: ApiConfig,
  log: FastifyBaseLogger,
  checkClient: () => void,
): Promise<AssetsResult> {
  const { customAssets } = schema;
  const isLive = and(eq(customAssets.source, 'custom'), isNull(customAssets.deletedAt));

  const assets: { id: string; assetId: string; pixels: number; meta: AssetBackupMeta }[] = [];
  await forEachPage(
    db,
    ASSET_BATCH_SIZE,
    (after) =>
      db
        .select({
          id: customAssets.id,
          assetId: customAssets.assetId,
          name: customAssets.name,
          manifest: customAssets.manifest,
          authorUserId: customAssets.authorUserId,
          createdAt: customAssets.createdAt,
        })
        .from(customAssets)
        .where(and(isLive, after ? gt(customAssets.id, after) : undefined))
        .orderBy(asc(customAssets.id))
        .limit(ASSET_BATCH_SIZE),
    (row, authors) => {
      assets.push({
        id: row.id,
        assetId: row.assetId,
        pixels: pixelCount(row.manifest),
        meta: { name: row.name, ...credit(row, authors) },
      });
    },
  );
  assets.sort((a, b) => a.pixels - b.pixels);

  const result: AssetsResult = { saved: 0, omitted: [], failed: [] };
  const deadline = Date.now() + config.backupAssetTimeMs;
  for (const { id, assetId, pixels, meta } of assets) {
    checkClient();
    const omit = (reason: string) => result.omitted.push({ id: assetId, reason });
    if (Date.now() >= deadline) {
      omit('no time left (BACKUP_ASSET_TIME_MS)');
      continue;
    }
    if (pixels > config.maxBackupAssetPixels) {
      omit(`${pixels} pixels are too many to rebuild (MAX_BACKUP_ASSET_PIXELS)`);
      continue;
    }

    const [row] = await db
      // Everything buildAssetUpload() needs, and not `rawZip` (see the file header).
      .select({
        assetId: customAssets.assetId,
        assetKind: customAssets.assetKind,
        name: customAssets.name,
        category: customAssets.category,
        manifest: customAssets.manifest,
        sprites: customAssets.sprites,
      })
      .from(customAssets)
      .where(and(eq(customAssets.id, id), isLive));
    if (!row) continue; // Deleted a moment ago.

    let upload: Awaited<ReturnType<typeof buildAssetUpload>>;
    try {
      upload = await buildAssetUpload(row);
    } catch (error) {
      log.error({ err: error, assetId }, 'backup: this asset cannot be rebuilt');
      result.failed.push({ id: assetId, reason: error instanceof Error ? error.message : 'unknown error' });
      continue;
    }
    // Not the end: a later asset can have more pixels and still be a smaller file.
    if (archive.bytes + upload.bytes.byteLength > config.maxBackupBytes) {
      omit('the backup is full (MAX_BACKUP_BYTES)');
      continue;
    }
    // Already compressed, so compressing it again would only cost time.
    put(archive, `_assets/${assetId}/upload.${upload.extension}`, upload.bytes, { compression: 'STORE' });
    put(archive, `_assets/${assetId}/meta.json`, JSON.stringify(meta, null, 2));
    result.saved += 1;
  }
  return result;
}

function addSoundtracks(archive: Archive, db: AnyDatabase): Promise<number> {
  const { soundtracks } = schema;
  return forEachPage(
    db,
    BATCH_SIZE,
    (after) =>
      db
        .select()
        .from(soundtracks)
        .where(and(isNull(soundtracks.deletedAt), after ? gt(soundtracks.id, after) : undefined))
        .orderBy(asc(soundtracks.id))
        .limit(BATCH_SIZE),
    (row, authors) => {
      const entry: SoundtrackBackup = { id: row.id, code: row.code, title: row.title, ...credit(row, authors) };
      put(archive, `_soundtracks/${row.id}.json`, JSON.stringify(entry, null, 2));
    },
  );
}

export function registerBackupExportRoutes(app: FastifyInstance, { config, db }: BackupExportRoutesDeps): void {
  /** Two at once would need twice the memory the limits allow for. */
  let exporting = false;

  async function buildBackup(log: FastifyBaseLogger, checkClient: () => void): Promise<{ buffer: Buffer; date: string }> {
    const generatedAt = new Date().toISOString();
    const archive: Archive = { zip: new JSZip(), bytes: 0 };
    const count = await addLayouts(archive, db);
    checkClient();
    const soundtracks = await addSoundtracks(archive, db);
    const assets = await addAssets(archive, db, config, log, checkClient);
    const manifest: BackupManifest = {
      schemaVersion: BACKUP_SCHEMA_VERSION,
      generatedAt,
      count,
      assets: assets.saved,
      soundtracks,
      omittedAssets: assets.omitted,
      failedAssets: assets.failed,
    };
    put(archive, 'manifest.json', JSON.stringify(manifest, null, 2));
    const buffer = await archive.zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    return { buffer, date: generatedAt.slice(0, 10) };
  }

  app.get(
    '/api/v1/admin/backup',
    {
      schema: {
        summary: 'A zip backup of every public and hidden layout, custom asset and soundtrack.',
        description:
          'Admin only — or an X-Backup-Api-Key header carrying the static shared secret the ' +
          'scheduled backup workflow uses. manifest.json at the root, then ' +
          '<slug>/{layout.json,meta.json} per layout — the same shape seed/ uses — ' +
          '_assets/<assetId>/{upload.zip|upload.json,meta.json} per custom asset and ' +
          '_soundtracks/<id>.json per soundtrack, so this can be ' +
          'mass-imported with POST /api/v1/admin/backup/import (which does NOT accept the shared ' +
          'secret; that route is admin-session only). Anything deleted is excluded: there is ' +
          'nothing to back up for something that is gone for good. So are built-in assets. ' +
          'Assets that do not fit the limits for a backup, or are damaged, are listed in ' +
          'manifest.json as omittedAssets and failedAssets. Only one backup is made at a time: a ' +
          'second request gets a 409.',
        tags: ['admin'],
      },
      // Its own bucket, not the general one: like the public NDJSON export,
      // this route's cost scales with the size of the index rather than being
      // constant, and it is the one place that is true for an admin route too.
      config: {
        rateLimit: {
          max: config.exportRateLimit.max,
          timeWindow: config.exportRateLimit.windowMs,
        },
      },
    },
    async (request, reply) => {
      const headerValue = request.headers[BACKUP_API_KEY_HEADER];
      const providedKey = typeof headerValue === 'string' ? headerValue : undefined;

      if (providedKey !== undefined) {
        // A key was asserted for this request — it either authorizes on its
        // own or the request is rejected outright. Never fall through to the
        // admin-session check below: that would turn a mistyped or
        // misconfigured shared secret into a confusing "not admin" response
        // instead of the actual problem, and would mean a caller's intended
        // auth method silently depends on whether a *different* credential
        // (a session cookie/header this caller likely never sent) also
        // happens to be present.
        if (!config.backupApiKey || !constantTimeEqual(providedKey, config.backupApiKey)) {
          throw ApiError.unauthorized('Invalid backup API key.');
        }
      } else {
        await requireCapability(db, config, request, 'admin');
      }

      const checkClient = () => {
        if (reply.raw.destroyed) throw new ApiError(499, 'client_closed_request', 'The client is gone.');
      };
      checkClient(); // It may have left already, and `close` need not come a second time.
      if (exporting) throw ApiError.conflict('Another backup is being made right now. Try again when it is done.');
      exporting = true;
      // Emitted once in any case: after the whole response, an error, or a lost connection.
      const closed = new Promise<void>((resolve) => reply.raw.once('close', resolve));
      const backup = buildBackup(request.log, checkClient);
      // Not before both: until then the zip is in memory.
      void Promise.allSettled([backup, closed]).then(() => {
        exporting = false;
      });

      const { buffer, date } = await backup;
      const filename = `pixel-index-backup-${date}.zip`;
      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="${filename}"`)
        .send(buffer);
    },
  );
}
