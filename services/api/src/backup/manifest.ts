/**
 * The zip-root `manifest.json` a backup export writes and an import reads
 * (#63) — same `schemaVersion`/`generatedAt` convention as `GET /api/v1/meta`
 * (`meta.ts`) and the list routes' response envelopes, so a backup is
 * self-describing the same way every other versioned shape in this API is.
 *
 * `seed/` itself deliberately carries no equivalent file (see #80's PR body):
 * it has no consumer for one — `seedIfEmpty()` globs directories rather than
 * reading an index, and it is git-tracked fixture data, not a generated
 * artifact. A backup zip is a different, freshly-generated thing each run,
 * which is exactly the case a manifest earns its keep for.
 */

/**
 * - 1: layouts only, `<slug>/{layout.json,meta.json}`.
 * - 2 (#151): also `_assets/<assetId>/{upload.zip|upload.json,meta.json}` and
 *   `_soundtracks/<id>.json`. An upload is a file rebuilt from what the site
 *   shows (`buildAssetUpload`), never the original. A slug cannot start with
 *   `_`, so neither can clash with a layout, and an API that only knows
 *   version 1 skips them.
 *
 * The import accepts every version up to this one.
 */
export const BACKUP_SCHEMA_VERSION = 2;

export interface BackupManifest {
  schemaVersion: number;
  generatedAt: string;
  /** Layouts only, as in version 1. */
  count: number;
  /** Custom assets. Absent in version 1, like `soundtracks`. */
  assets?: number;
  soundtracks?: number;
  /**
   * Assets that exist but are not in this zip, by asset id: left out by one of
   * the limits in config.ts, or broken in the database. Always there in
   * version 2, and `backup.yml` fails when either has an entry.
   */
  omittedAssets?: MissingAsset[];
  failedAssets?: MissingAsset[];
}

export interface MissingAsset {
  id: string;
  reason: string;
}
