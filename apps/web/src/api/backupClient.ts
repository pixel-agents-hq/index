/**
 * The admin backup routes (#63, #151, #155): download the current state, and
 * mass-import a backup zip. Both take an admin's Discord session only — the
 * scheduled workflow's `X-Backup-Api-Key` is never sent from the browser.
 *
 * Neither takes an `AbortSignal`. The import is a write (see manageClient.ts's
 * note on why those are never cancellable), and the download is an explicit
 * click whose answer the admin is waiting for, not a screen's background read.
 */
import { apiRequest, toQueryString } from './client';

export interface ImportKindReport {
  created: number;
  updated: number;
  failed: { id: string; reason: string }[];
}

/**
 * `POST /api/v1/admin/backup/import`'s 200 body (import.ts's ImportReportBody).
 * The top-level `created`/`updated`/`failed` are layouts only. `assets` and
 * `soundtracks` are optional here because an API from before #151 does not
 * send them: it imported only the layouts.
 */
export interface ImportReport {
  schemaVersion: number;
  created: number;
  updated: number;
  failed: { slug: string; reason: string }[];
  assets?: ImportKindReport;
  soundtracks?: ImportKindReport;
}

export function downloadBackup(accessToken: string): Promise<Blob> {
  return apiRequest('/api/v1/admin/backup', { accessToken, parseAs: 'blob' });
}

export function importBackup(zip: Blob, reason: string, accessToken: string): Promise<ImportReport> {
  return apiRequest(`/api/v1/admin/backup/import${toQueryString({ reason: reason || undefined })}`, {
    method: 'POST',
    body: zip,
    headers: { 'content-type': 'application/zip' },
    accessToken,
  });
}
