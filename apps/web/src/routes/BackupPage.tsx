import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { downloadBackup, importBackup, type ImportKindReport, type ImportReport } from '../api/backupClient';
import { API_BASE_URL, ApiError } from '../api/client';
import { useAuth } from '../auth/authState';
import { type BackupSummary, inspectBackup, KNOWN_BACKUP_VERSION } from '../backup/inspectBackup';

/**
 * `/admin/backup` (#155): save the current state, and restore a backup zip
 * through `POST /api/v1/admin/backup/import` — what "Restoring a backup" in
 * docs/deployment.md used to do with a script pasted into the console.
 *
 * The route is behind `RequireAuth role="admin"`, but that is only UX: the API
 * refuses both routes to anyone but an admin session, and a refusal is
 * explained here like every other error.
 */

/** Where the import goes: the API this build talks to, which is not always the site's own host. */
function apiHost(): string {
  try {
    return new URL(API_BASE_URL).host;
  } catch {
    return API_BASE_URL;
  }
}

const REASON_MAX = 300;

function describeSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** What went wrong, in words an admin can act on. `during` says which request it was. */
function explainBackupError(error: unknown, during: 'import' | 'download'): string {
  if (!(error instanceof ApiError)) return 'Something unexpected went wrong.';
  const nothing = during === 'import' ? ' Nothing was imported.' : '';
  switch (error.status) {
    case 0:
      return during === 'import'
        ? 'The connection was lost before the API answered. A very large zip may have been refused ' +
            'by a proxy in front of the API, or the import took too long for it. The import may have ' +
            'run in part: check the history before you try again.'
        : `${error.message} A very large backup can take longer than a proxy in front of the API waits.`;
    case 401:
      return `Your session has expired. Reload the page, log in again and retry.${nothing}`;
    case 403:
      return `This account may not do this: it is not an admin, or no longer a member of the configured Discord server.${nothing}`;
    case 409:
      return 'Another backup is being made right now. Try again when it is done.';
    case 413:
      return (
        'The zip is larger than this API accepts (MAX_IMPORT_BYTES, 50 MB unless the deployment ' +
        `changed it). Raise the limit on the API and try again.${nothing}`
      );
    case 429:
      return `Too many requests. Wait a minute and try again.${nothing}`;
    case 400:
      // import.ts's other version refusal (a manifest that names no version)
      // is a bad zip, which updating the API would not fix.
      if (/only knows versions up to/i.test(error.message)) {
        return `This backup comes from a newer version of the API than this one. Update the API first. (${error.message})`;
      }
      return `The API refused this zip: ${error.message}`;
    default:
      return error.message;
  }
}

interface KindRow {
  label: string;
  report: ImportKindReport | null;
}

function kindRows(report: ImportReport): KindRow[] {
  return [
    {
      label: 'Layouts',
      report: {
        created: report.created,
        updated: report.updated,
        failed: report.failed.map(({ slug, reason }) => ({ id: slug, reason })),
      },
    },
    { label: 'Custom assets', report: report.assets ?? null },
    { label: 'Soundtracks', report: report.soundtracks ?? null },
  ];
}

function ImportResult({ report, summary }: { report: ImportReport; summary: BackupSummary }) {
  const rows = kindRows(report);
  const failures = rows.reduce((sum, row) => sum + (row.report?.failed.length ?? 0), 0);
  const imported = rows.reduce((sum, row) => sum + (row.report ? row.report.created + row.report.updated : 0), 0);
  // An API from before #151 answers without these, having imported only the layouts.
  const skippedKinds = !report.assets && !report.soundtracks && summary.assets + summary.soundtracks > 0;

  let headline: { text: string; tone: 'success' | 'warning' | 'danger' };
  if (failures > 0) {
    headline = {
      text: `Not everything was restored: ${plural(failures, 'entry', 'entries')} failed. The rest was imported.`,
      tone: 'danger',
    };
  } else if (imported === 0) {
    headline = { text: 'Nothing was imported. Check that this is the right backup.', tone: 'warning' };
  } else if (skippedKinds) {
    headline = {
      text: 'Only the layouts were restored: this API is too old to import custom assets and soundtracks.',
      tone: 'warning',
    };
  } else {
    headline = { text: 'Everything in the backup was restored.', tone: 'success' };
  }

  const toneClass = {
    success: 'border-accent bg-accent-soft text-ink',
    warning: 'border-warning bg-warning-soft text-warning-strong',
    danger: 'border-danger bg-danger-soft text-danger',
  }[headline.tone];

  return (
    <section aria-label="Import result" className="mt-6">
      <div role="status" className={`border-2 px-4 py-3 ${toneClass}`}>
        <p className="font-medium">{headline.text}</p>
      </div>
      <table className="mt-4 w-full border-collapse text-sm">
        <thead>
          <tr className="text-left text-muted">
            <th className="py-1 pr-4 font-normal">Kind</th>
            <th className="py-1 pr-4 font-normal">Created</th>
            <th className="py-1 pr-4 font-normal">Updated</th>
            <th className="py-1 font-normal">Failed</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className="border-t border-border text-ink">
              <th scope="row" className="py-1 pr-4 text-left font-medium">{row.label}</th>
              {row.report ? (
                <>
                  <td className="py-1 pr-4">{row.report.created}</td>
                  <td className="py-1 pr-4">{row.report.updated}</td>
                  <td className={`py-1 ${row.report.failed.length > 0 ? 'font-medium text-danger' : ''}`}>
                    {row.report.failed.length}
                  </td>
                </>
              ) : (
                <td colSpan={3} className="py-1 text-muted">Not imported: the API did not report this kind.</td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.map((row) =>
        row.report && row.report.failed.length > 0 ? (
          <div key={row.label} className="mt-4">
            <h3 className="text-sm font-medium text-danger">{row.label} that failed</h3>
            <ul className="mt-1 list-none p-0 text-sm">
              {row.report.failed.map((failure) => (
                <li key={failure.id} className="border-t border-border py-1">
                  <code className="text-ink">{failure.id}</code>
                  <span className="text-muted"> — {failure.reason}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null,
      )}
      <p className="mt-4 text-sm text-muted">
        Each restored entry is recorded in the <Link to="/admin/history" className="text-accent">history</Link>.
        Repeating the import is safe, for example after fixing what made entries fail.
      </p>
    </section>
  );
}

export function BackupPage() {
  const { accessToken } = useAuth();
  const host = apiHost();

  const [file, setFile] = useState<File | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [summary, setSummary] = useState<BackupSummary | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState('');
  const [importing, setImporting] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  /**
   * The guard against a second import, not `importing`: state only changes on
   * the next render, so two clicks in the same frame would both see `false`.
   */
  const importingRef = useRef(false);
  /** The same guard for the download, which the API also only runs once at a time. */
  const downloadingRef = useRef(false);
  /** The latest pick, so a slow read of an earlier file cannot replace its summary. */
  const pickRef = useRef<File | null>(null);

  async function pick(picked: File | null) {
    pickRef.current = picked;
    setFile(picked);
    setSummary(null);
    setProblem(null);
    setConfirmed(false);
    setReport(null);
    setImportError(null);
    setInspecting(picked !== null);
    if (!picked) return;
    const result = await inspectBackup(picked).catch(() => ({
      ok: false as const,
      problem: 'This file could not be read.',
    }));
    if (pickRef.current !== picked) return;
    setInspecting(false);
    if (result.ok) setSummary(result.summary);
    else setProblem(result.problem);
  }

  async function runImport() {
    if (!file || !summary || !confirmed || !accessToken || importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    setReport(null);
    setImportError(null);
    try {
      setReport(await importBackup(file, reason.trim(), accessToken));
    } catch (error) {
      setImportError(explainBackupError(error, 'import'));
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  }

  async function runDownload() {
    if (!accessToken || downloadingRef.current || importingRef.current) return;
    downloadingRef.current = true;
    setDownloading(true);
    setDownloadError(null);
    try {
      const blob = await downloadBackup(accessToken);
      const url = URL.createObjectURL(blob);
      const anchor = Object.assign(document.createElement('a'), {
        href: url,
        download: `pixel-index-backup-${new Date().toISOString().slice(0, 10)}.zip`,
      });
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      // After the click has handed the blob to the download, not before.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      setDownloadError(explainBackupError(error, 'download'));
    } finally {
      downloadingRef.current = false;
      setDownloading(false);
    }
  }

  const newer = typeof summary?.schemaVersion === 'number' && summary.schemaVersion > KNOWN_BACKUP_VERSION;
  const layoutsOnly = summary !== null && summary.schemaVersion !== null && summary.schemaVersion < 2;

  return (
    <div className="max-w-3xl">
      <p className="text-sm"><Link to="/admin" className="text-accent">← Admin</Link></p>
      <h1 className="mt-2 font-display text-2xl text-ink">Backups</h1>
      <p className="mt-1 text-sm text-muted">
        Server: <code className="text-ink">{host}</code>. Backups hold every public and hidden layout, custom
        asset and soundtrack. The daily backup workflow keeps one too.
      </p>

      <section className="mt-6 border-2 border-border p-4">
        <h2 className="font-display text-lg text-ink">Save the current state</h2>
        <p className="mt-1 text-sm text-muted">
          Download a backup of what is on {host} now, before you overwrite anything. It can take a minute.
        </p>
        <button
          type="button"
          onClick={() => void runDownload()}
          disabled={downloading || importing}
          className="mt-3 border-2 border-border px-4 py-2 text-sm text-ink hover:border-accent disabled:opacity-50"
        >
          {downloading ? 'Preparing backup…' : 'Download current backup'}
        </button>
        {downloadError && <p role="alert" className="mt-2 text-sm text-danger">{downloadError}</p>}
      </section>

      <section className="mt-6 border-2 border-border p-4">
        <h2 className="font-display text-lg text-ink">Import a backup</h2>
        <label className="mt-3 block text-sm text-ink">
          Backup zip
          <input
            type="file"
            accept="application/zip,.zip"
            disabled={importing}
            onChange={(event) => void pick(event.target.files?.[0] ?? null)}
            className="mt-1 block text-sm"
          />
        </label>

        {inspecting && <p className="mt-3 text-sm text-muted">Reading the zip…</p>}
        {problem && <p role="alert" className="mt-3 border-2 border-danger bg-danger-soft px-4 py-3 text-sm text-danger">{problem}</p>}

        {file && summary && (
          <>
            <dl aria-label="Backup summary" className="mt-4 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">Goes to</dt>
              <dd className="font-medium text-ink">{host}</dd>
              <dt className="text-muted">File</dt>
              <dd className="text-ink">{file.name} ({describeSize(file.size)})</dd>
              <dt className="text-muted">Backup date</dt>
              <dd className="text-ink">
                {summary.generatedAt
                  ? new Date(summary.generatedAt).toLocaleString()
                  : 'Unknown: the zip has no manifest.json'}
              </dd>
              <dt className="text-muted">Layouts</dt>
              <dd className="text-ink">{summary.layouts}</dd>
              <dt className="text-muted">Custom assets</dt>
              <dd className="text-ink">{summary.assets}</dd>
              <dt className="text-muted">Soundtracks</dt>
              <dd className="text-ink">{summary.soundtracks}</dd>
            </dl>
            {layoutsOnly && (
              <p className="mt-3 text-sm text-muted">
                This backup was made before custom assets and soundtracks were backed up. It restores the layouts.
              </p>
            )}
            {summary.missingAssets > 0 && (
              <p className="mt-3 text-sm text-warning-strong">
                The backup itself left out {plural(summary.missingAssets, 'asset')} (see omittedAssets and
                failedAssets in its manifest.json). Those cannot be restored from it.
              </p>
            )}
            {newer && (
              <p className="mt-3 text-sm text-warning-strong">
                This backup has version {summary.schemaVersion}, newer than this page knows
                ({KNOWN_BACKUP_VERSION}). The API refuses it unless it has been updated.
              </p>
            )}

            <div className="mt-4 border-2 border-warning bg-warning-soft px-4 py-3 text-sm text-warning-strong">
              <p className="font-medium">The import overwrites what is on {host}.</p>
              <ul className="mt-1 list-disc pl-5">
                <li>Layouts, assets and soundtracks that already exist are replaced by the backup's copy. Anything edited since the backup is lost.</li>
                <li>Entries hidden or deleted since the backup come back.</li>
                <li>Entries that are not in the backup stay as they are.</li>
              </ul>
              <label className="mt-3 flex items-start gap-2 text-ink">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={importing}
                  onChange={(event) => setConfirmed(event.target.checked)}
                  className="mt-1"
                />
                <span>I want to overwrite the entries on {host} with this backup.</span>
              </label>
            </div>

            <label className="mt-4 block text-sm text-ink">
              Reason (optional, goes into the history)
              <input
                value={reason}
                maxLength={REASON_MAX}
                disabled={importing}
                onChange={(event) => setReason(event.target.value)}
                placeholder="e.g. restore production backup from 2027-01-01"
                className="mt-1 block w-full border border-border bg-canvas px-3 py-1.5 text-sm text-ink"
              />
            </label>

            <button
              type="button"
              onClick={() => void runImport()}
              disabled={!confirmed || importing}
              className="mt-4 border-2 border-danger px-4 py-2 text-sm font-medium text-danger hover:bg-danger-soft disabled:opacity-50"
            >
              {importing ? 'Importing… keep this page open' : `Import into ${host}`}
            </button>
          </>
        )}

        {importError && <p role="alert" className="mt-4 border-2 border-danger bg-danger-soft px-4 py-3 text-sm text-danger">{importError}</p>}
        {report && summary && <ImportResult report={report} summary={summary} />}
      </section>
    </div>
  );
}
