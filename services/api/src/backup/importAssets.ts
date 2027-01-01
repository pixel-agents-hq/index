/**
 * The custom-asset and soundtrack halves of a backup import (#151) —
 * `import.ts` owns the route, the layouts and the report.
 *
 * Both follow the layout import's rules: an entry goes through the same
 * validation as an upload, one that already exists is overwritten, and one
 * deleted since the backup comes back. They differ from it in one way. A
 * layout's slug is overwritten whoever owns it now; an asset id or soundtrack
 * id that belongs to *someone else* here is a reported failure, because these
 * ids are handed out per upload: the same id under another author is another
 * person's work, not an older copy of this one.
 *
 * An asset's file is the one the export rebuilt (`buildAssetUpload`), not the
 * original upload, so a restored row has the rebuilt one in `rawZip` and the
 * asset id itself in `requestedAssetId`. A row that still has the same content
 * keeps both. Everything published is the same,
 * down to the pixel, except the PNG names in a furniture manifest. A character
 * profile is composed again, so its pixels are those of the Pixel Agents
 * pinned now.
 */

import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { crc32 } from 'node:zlib';

import { knownFurnitureIds, withFormats } from '@pixel-index/layout-core';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FromSchema } from 'json-schema-to-ts';
import type JSZip from 'jszip';

import { ASSET_ID_RE } from '../assets/manifest.js';
import { decodeUpload } from '../assets/submit.js';
import { issue, issuesFromAjvErrors } from '../assets/zip.js';
import type { ApiConfig } from '../config.js';
import type { AnyDatabase } from '../db/client.js';
import { one } from '../db/rows.js';
import * as schema from '../db/schema.js';
import { ApiError } from '../errors.js';
import { isUniqueViolation } from '../layouts/metadata.js';
import { resolveAuthorFromMeta } from '../layouts/query.js';
import { recordModerationAction } from '../moderation/audit.js';
import { validateSoundtrack } from '../soundtracks/routes.js';

export interface ImportContext {
  config: ApiConfig;
  db: AnyDatabase;
  zip: JSZip;
  actor: schema.User;
  reason: string | null;
}

/** Far more than an entry's JSON needs; only there to stop a zip bomb. */
export const MAX_JSON_BYTES = 64 * 1024;
/** The same for manifest.json, which can list thousands of assets that were left out. */
export const MAX_MANIFEST_BYTES = 5_000_000;

const creditProperties = {
  author: { type: 'string', minLength: 1, maxLength: 60 },
  authorDiscordId: { type: 'string', pattern: '^[0-9]{17,20}$' },
  createdAt: { type: 'string', format: 'date-time' },
} as const;

const assetMetaSchema = {
  type: 'object',
  additionalProperties: false,
  properties: { name: { type: 'string', minLength: 1 }, ...creditProperties },
  required: ['name', 'author', 'authorDiscordId'],
} as const;
/** `_assets/<assetId>/meta.json`. Kind, category and tags are not in it: they come from the file beside it. */
export type AssetBackupMeta = FromSchema<typeof assetMetaSchema>;

const soundtrackSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', format: 'uuid' },
    code: { type: 'string', maxLength: 40 },
    title: { type: ['string', 'null'] },
    ...creditProperties,
  },
  required: ['id', 'code', 'title', 'author', 'authorDiscordId'],
} as const;
/** `_soundtracks/<id>.json`. */
export type SoundtrackBackup = FromSchema<typeof soundtrackSchema>;

const ajv = withFormats(new Ajv2020({ allErrors: true, strict: false }));
const validateAssetMeta = ajv.compile(assetMetaSchema);
const validateSoundtrackEntry = ajv.compile(soundtrackSchema);

/**
 * The CRC-32 the zip declares for an entry. JSZip keeps it on an internal
 * field only, as a signed number; a file added in memory has none.
 */
function declaredCrc32(file: JSZip.JSZipObject): number | undefined {
  const crc32 = (file as unknown as { _data?: { crc32?: unknown } })._data?.crc32;
  return typeof crc32 === 'number' ? crc32 >>> 0 : undefined;
}

/**
 * A zip entry's bytes, giving up as soon as they pass `maxBytes`. The size a
 * zip declares for an entry is the sender's claim, so it is counted instead.
 *
 * The CRC is checked here, over the bytes as they stream past, so a damaged
 * zip is an error rather than different content. Not with JSZip's
 * `checkCRC32`, which unpacks every entry when the zip is loaded, before any
 * of these limits.
 */
export async function readEntry(zip: JSZip, path: string, maxBytes: number): Promise<Buffer> {
  const file = zip.file(path);
  if (!file) throw ApiError.badRequest(`missing ${path}`);
  const chunks: Buffer[] = [];
  let size = 0;
  let crc = 0;
  try {
    // wrap(): JSZip streams with readable-stream 2, which has no async iterator.
    for await (const chunk of new Readable().wrap(file.nodeStream()) as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw ApiError.badRequest(`${path} is larger than ${maxBytes} bytes`);
      crc = crc32(chunk, crc);
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // A stored byte flipped in the deflate stream usually fails right here.
    throw ApiError.badRequest(`${path} is damaged: it could not be unpacked`);
  }
  const expected = declaredCrc32(file);
  if (expected !== undefined && crc !== expected) {
    throw ApiError.badRequest(`${path} is damaged: its CRC does not match its content`);
  }
  return Buffer.concat(chunks);
}

async function readJson(zip: JSZip, path: string, validate: ValidateFunction): Promise<unknown> {
  const text = (await readEntry(zip, path, MAX_JSON_BYTES)).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw ApiError.badRequest(`${path} is not valid JSON`);
  }
  if (!validate(parsed)) {
    throw ApiError.validation(
      issuesFromAjvErrors(validate.errors).map((i) => ({ code: 'meta.schema' as const, ...i })),
      `Invalid ${path}.`,
    );
  }
  return parsed;
}

/**
 * The `createdAt` column for a restored row: nothing when the backup has no
 * date, so a new row gets the import time and an existing one keeps its own.
 * The schema's `date-time` format still lets through dates that JavaScript or
 * Postgres cannot hold, and one in the future would top "newest" until then.
 */
export function restoredCreatedAt(value: string | undefined): { createdAt?: Date } {
  if (value === undefined) return {};
  const createdAt = new Date(value);
  const tomorrow = Date.now() + 24 * 60 * 60_000;
  if (!(createdAt.getTime() > 0 && createdAt.getTime() < tomorrow)) {
    throw issue('/createdAt', `"${value}" is not a possible creation date`);
  }
  return { createdAt };
}

/** Equal apart from the PNG names, which are the one thing a rebuilt furniture manifest changes. */
function samePublishedManifest(stored: unknown, decoded: unknown): boolean {
  const comparable = (manifest: unknown) =>
    JSON.parse(JSON.stringify(manifest, (key, value: unknown) => (key === 'file' ? undefined : value))) as unknown;
  return isDeepStrictEqual(comparable(stored), comparable(decoded));
}

export async function importAsset(
  { config, db, zip, actor, reason }: ImportContext,
  assetId: string,
): Promise<'created' | 'updated'> {
  if (!ASSET_ID_RE.test(assetId)) throw ApiError.badRequest('not a valid asset id');
  const dir = `_assets/${assetId}`;
  const meta = (await readJson(zip, `${dir}/meta.json`, validateAssetMeta)) as AssetBackupMeta;
  const createdAt = restoredCreatedAt(meta.createdAt);
  const rawZip = await readEntry(
    zip,
    zip.file(`${dir}/upload.json`) ? `${dir}/upload.json` : `${dir}/upload.zip`,
    config.maxAssetZipBytes,
  );

  // Every id but this one counts as taken, so the decoder assigns exactly the
  // id the asset had, suffix included, or none at all. The file name is what
  // names a character profile that has no name of its own.
  const decoded = await decodeUpload(config, rawZip, `${meta.name}.json`, (id) => id !== assetId).catch(
    (error: unknown) => {
      if (error instanceof ApiError && error.code === 'internal_error') {
        throw ApiError.badRequest('the upload belongs to a different asset id');
      }
      throw error;
    },
  );

  try {
    return await db.transaction(async (tx: AnyDatabase) => {
      const { authorUserId } = await resolveAuthorFromMeta(tx, meta);
      // Not the whole row: sprites alone can be tens of megabytes (#138).
      const [existing] = await tx
        .select({
          id: schema.customAssets.id,
          name: schema.customAssets.name,
          manifest: schema.customAssets.manifest,
          source: schema.customAssets.source,
          authorUserId: schema.customAssets.authorUserId,
          deletedAt: schema.customAssets.deletedAt,
        })
        .from(schema.customAssets)
        .where(eq(schema.customAssets.assetId, assetId));
      if (existing ? existing.source === 'builtin' : knownFurnitureIds(config.upstreamDir).has(assetId)) {
        throw ApiError.conflict('this id now belongs to a built-in asset');
      }
      if (existing && existing.authorUserId !== authorUserId) {
        throw ApiError.conflict('this id belongs to another author here');
      }

      // Already this asset? Then its original upload stays, rather than being
      // replaced by the rebuilt one. Postgres compares the sprites, so that
      // the stored ones never have to be loaded.
      let unchanged = false;
      if (existing && samePublishedManifest(existing.manifest, decoded.manifest)) {
        const [same] = await tx
          .select({ id: schema.customAssets.id })
          .from(schema.customAssets)
          .where(
            and(
              eq(schema.customAssets.id, existing.id),
              sql`${schema.customAssets.sprites} = ${JSON.stringify(decoded.sprites)}::jsonb`,
            ),
          );
        unchanged = same !== undefined;
      }

      const columns = {
        assetKind: decoded.assetKind,
        requestedAssetId: decoded.requestedAssetId,
        name: decoded.name,
        category: decoded.category,
        manifest: decoded.manifest,
        sprites: decoded.sprites,
        tags: decoded.tags,
        rawZip,
        deletedAt: null,
        ...createdAt,
      };
      const row = one(
        existing
          ? await tx
              .update(schema.customAssets)
              // The download routes' ETag is updatedAt.
              .set(
                unchanged
                  ? { tags: decoded.tags, deletedAt: null, ...createdAt }
                  : { ...columns, updatedAt: new Date() },
              )
              .where(eq(schema.customAssets.id, existing.id))
              .returning({ id: schema.customAssets.id })
          : await tx
              .insert(schema.customAssets)
              .values({ ...columns, assetId, authorUserId, source: 'custom' })
              .returning({ id: schema.customAssets.id }),
      );
      await recordModerationAction(tx, {
        actorUserId: actor.id,
        actorLabel: actor.username,
        action: 'layout.import',
        targetType: 'asset',
        targetId: row.id,
        reason,
        before: existing ? { assetId, name: existing.name, deletedAt: existing.deletedAt } : null,
        after: { assetId, name: decoded.name, deletedAt: null },
      });
      return existing ? 'updated' : 'created';
    });
  } catch (error) {
    if (isUniqueViolation(error, 'custom_assets_asset_id_key')) {
      throw ApiError.conflict('this id was just taken by another upload');
    }
    throw error;
  }
}

export async function importSoundtrack(
  { db, zip, actor, reason }: ImportContext,
  id: string,
): Promise<'created' | 'updated'> {
  const entry = (await readJson(zip, `_soundtracks/${id}.json`, validateSoundtrackEntry)) as SoundtrackBackup;
  if (entry.id !== id) throw ApiError.badRequest('the id inside the file does not match its name');
  const { code, mood, title } = validateSoundtrack(entry.code, entry.title);
  const createdAt = restoredCreatedAt(entry.createdAt);

  try {
    return await db.transaction(async (tx: AnyDatabase) => {
      const { authorUserId } = await resolveAuthorFromMeta(tx, entry);
      const [sameId] = await tx.select().from(schema.soundtracks).where(eq(schema.soundtracks.id, id));
      if (sameId && (sameId.authorUserId !== authorUserId || sameId.code !== code)) {
        throw ApiError.conflict('this id belongs to another soundtrack here');
      }
      // Live first: the author may have deleted this entry and published the
      // tune again, and there is only ever one live entry per author and tune.
      const [live] = await tx
        .select()
        .from(schema.soundtracks)
        .where(
          and(
            eq(schema.soundtracks.authorUserId, authorUserId),
            eq(schema.soundtracks.code, code),
            isNull(schema.soundtracks.deletedAt),
          ),
        );
      const existing = live ?? sameId;

      const columns = { title, deletedAt: null, ...createdAt };
      const row = one(
        existing
          ? await tx
              .update(schema.soundtracks)
              .set({ ...columns, updatedAt: new Date() })
              .where(eq(schema.soundtracks.id, existing.id))
              .returning()
          : await tx.insert(schema.soundtracks).values({ ...columns, id, code, mood, authorUserId }).returning(),
      );
      await recordModerationAction(tx, {
        actorUserId: actor.id,
        actorLabel: actor.username,
        action: 'layout.import',
        targetType: 'soundtrack',
        targetId: row.id,
        reason,
        before: existing ? { code, title: existing.title, deletedAt: existing.deletedAt } : null,
        after: { code, title, deletedAt: null },
      });
      return existing ? 'updated' : 'created';
    });
  } catch (error) {
    if (isUniqueViolation(error, 'soundtracks_author_code_key')) throw ApiError.conflict('the author just published this tune');
    throw error;
  }
}
