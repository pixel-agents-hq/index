/**
 * Reads a picked backup zip in the browser before anything is sent (#155), so
 * the admin sees what they are about to import, and the common wrong-file
 * mistakes are caught with an explanation instead of an import that reports
 * all zeros.
 *
 * The entry patterns are the ones `POST /api/v1/admin/backup/import` itself
 * uses (services/api/src/backup/import.ts), so the counts here are the entries
 * the API will try. manifest.ts describes the format.
 */

/** The newest backup format this page knows (services/api/src/backup/manifest.ts's BACKUP_SCHEMA_VERSION). */
export const KNOWN_BACKUP_VERSION = 2;

export interface BackupSummary {
  /** `manifest.json`'s `generatedAt`, or null for a hand-made zip without one. */
  generatedAt: string | null;
  /** `manifest.json`'s `schemaVersion`, or null without one. */
  schemaVersion: number | null;
  layouts: number;
  assets: number;
  soundtracks: number;
  /** Assets the backup itself says it left out or could not rebuild (manifest version 2). */
  missingAssets: number;
}

export type InspectResult = { ok: true; summary: BackupSummary } | { ok: false; problem: string };

const LAYOUT = /^([^/]+)\/layout\.json$/;
const ASSET = /^_assets\/([^/]+)\/[^/]+$/;
const SOUNDTRACK = /^_soundtracks\/([^/]+)\.json$/;

function distinct(paths: string[], pattern: RegExp): number {
  return new Set(paths.flatMap((path) => pattern.exec(path)?.[1] ?? [])).size;
}

interface ManifestShape {
  schemaVersion?: unknown;
  generatedAt?: unknown;
  omittedAssets?: unknown;
  failedAssets?: unknown;
}

export async function inspectBackup(file: Blob): Promise<InspectResult> {
  // Loaded here rather than at the top: only this admin page needs a zip
  // reader, and the rest of the site should not download one.
  const { default: JSZip } = await import('jszip');
  let zip: InstanceType<typeof JSZip>;
  try {
    zip = await JSZip.loadAsync(file);
  } catch {
    return { ok: false, problem: 'This file is not a zip. Pick the backup.zip a backup run produced.' };
  }

  const paths = Object.values(zip.files)
    .filter((entry) => !entry.dir)
    .map((entry) => entry.name);
  const layouts = distinct(paths, LAYOUT);
  const assets = distinct(paths, ASSET);
  const soundtracks = distinct(paths, SOUNDTRACK);

  if (layouts + assets + soundtracks === 0) {
    if (paths.some((path) => path.toLowerCase().endsWith('.zip'))) {
      return {
        ok: false,
        problem:
          'This zip holds another zip. The file GitHub downloads for a workflow artifact wraps ' +
          'backup.zip in one more zip: unpack it, and pick the backup.zip inside.',
      };
    }
    if (paths.some((path) => path.endsWith('/manifest.json'))) {
      return {
        ok: false,
        problem:
          'The backup is inside a folder in this zip. Pick the original backup.zip instead of ' +
          'zipping an unpacked folder again.',
      };
    }
    return { ok: false, problem: 'This zip holds no layouts, assets or soundtracks. It is not a backup.' };
  }

  let manifest: ManifestShape | null = null;
  const manifestFile = zip.file('manifest.json');
  if (manifestFile) {
    try {
      manifest = JSON.parse(await manifestFile.async('string')) as ManifestShape | null;
    } catch {
      return { ok: false, problem: 'manifest.json in this zip is not valid JSON. The zip is damaged.' };
    }
  }

  const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
  return {
    ok: true,
    summary: {
      generatedAt: typeof manifest?.generatedAt === 'string' ? manifest.generatedAt : null,
      schemaVersion: typeof manifest?.schemaVersion === 'number' ? manifest.schemaVersion : null,
      layouts,
      assets,
      soundtracks,
      missingAssets: count(manifest?.omittedAssets) + count(manifest?.failedAssets),
    },
  };
}
