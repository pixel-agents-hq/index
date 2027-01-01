import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { strToU8, zipSync } from 'fflate';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ImportReport } from '../api/backupClient';
import { App } from '../App';
import { AuthProvider } from '../auth/AuthProvider';
import { requestUrl } from '../test/fetchStub';
import { ThemeProvider } from '../theme/ThemeProvider';
import { BackupPage } from './BackupPage';

beforeEach(() => {
  location.hash = '#pixelIndexLoginCode=test-code';
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  location.hash = '';
});

function authResponse(role: 'user' | 'admin') {
  return {
    accessToken: 'access-token',
    refreshToken: 'refresh-token',
    expiresInMs: 900_000,
    user: { id: 'u-1', username: 'person', displayName: 'Person', avatarUrl: null, role, capabilityCheckedAt: null, capabilityCacheTtlMs: 60000, submission: { allowed: true, reason: null, inviteUrl: null } },
  };
}

const EMPTY_KIND = { created: 0, updated: 0, failed: [] };

/** A backup in the shape GET /api/v1/admin/backup makes (services/api/src/backup/manifest.ts). */
async function backupZip(options: BackupOptions = {}): Promise<File> {
  return new File([backupBytes(options)], 'backup.zip', { type: 'application/zip' });
}

interface BackupOptions { version?: 1 | 2 | 3 | null; manifest?: boolean; omitted?: number }

function backupBytes(options: BackupOptions): ArrayBuffer {
  const { version = 2, manifest = true, omitted = 0 } = options;
  const zip: Record<string, Uint8Array> = {};
  if (manifest) {
    zip['manifest.json'] = strToU8(
      JSON.stringify({
        ...(version === null ? {} : { schemaVersion: version }),
        generatedAt: '2027-01-01T03:00:00.000Z',
        count: 1,
        ...(version !== null && version >= 2
          ? {
              assets: 1,
              soundtracks: 1,
              omittedAssets: Array.from({ length: omitted }, (_, i) => ({ id: `big-${i}`, reason: 'too big' })),
              failedAssets: [],
            }
          : {}),
      }),
    );
  }
  zip['blue-office/layout.json'] = strToU8('{}');
  zip['blue-office/meta.json'] = strToU8('{}');
  if (version !== null && version >= 2) {
    zip['_assets/chair-1/upload.zip'] = strToU8('zip');
    zip['_assets/chair-1/meta.json'] = strToU8('{}');
    zip['_soundtracks/tune-1.json'] = strToU8('{}');
  }
  return zipSync(zip).buffer;
}

type ImportHandler = (init: RequestInit | undefined, url: string) => Promise<Response> | Response;

function stubFetch({ role = 'admin', onImport, onDownload }: {
  role?: 'user' | 'admin';
  onImport?: ImportHandler;
  onDownload?: () => Response | Promise<Response>;
} = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    if (url.includes('/auth/token')) return Response.json(authResponse(role));
    if (url.includes('/api/v1/admin/backup/import') && onImport) return onImport(init, url);
    if (url.endsWith('/api/v1/admin/backup') && onDownload) return onDownload();
    if (url.includes('/api/v1/meta')) {
      return Response.json({ schemaVersion: 1, generatedAt: '2027-01-01T00:00:00.000Z', apiCommit: null, pixelAgents: { version: null, commit: null, layoutRevision: 0 }, count: 0, discordInviteUrl: null });
    }
    return Response.json({ error: 'not_found', message: `unexpected ${url}` }, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function importCalls(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls.filter(([input]) => requestUrl(input).includes('/admin/backup/import'));
}

function renderPage() {
  return render(
    <MemoryRouter>
      <AuthProvider><BackupPage /></AuthProvider>
    </MemoryRouter>,
  );
}

async function pickFile(file: File) {
  fireEvent.change(await screen.findByLabelText('Backup zip'), { target: { files: [file] } });
}

async function confirmAndImport(reason?: string) {
  fireEvent.click(await screen.findByRole('checkbox', { name: /overwrite the entries/ }));
  if (reason) fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: reason } });
  fireEvent.click(screen.getByRole('button', { name: /^Import into/ }));
}

function report(overrides: Partial<ImportReport> = {}): ImportReport {
  return {
    schemaVersion: 2,
    created: 1,
    updated: 0,
    failed: [],
    assets: { created: 1, updated: 0, failed: [] },
    soundtracks: { created: 0, updated: 1, failed: [] },
    ...overrides,
  };
}

describe('BackupPage', () => {
  it('summarizes the backup, asks for confirmation, and restores layouts, an asset and a soundtrack', async () => {
    const fetchMock = stubFetch({ onImport: () => Response.json(report()) });
    renderPage();
    await pickFile(await backupZip());

    const list = await screen.findByLabelText('Backup summary');
    expect(within(list).getByText('localhost:3000')).toBeInTheDocument();
    expect(within(list).getByText(new Date('2027-01-01T03:00:00.000Z').toLocaleString())).toBeInTheDocument();
    const counts = within(list).getAllByText('1');
    expect(counts).toHaveLength(3); // layouts, assets, soundtracks
    expect(screen.getByText(/overwrites what is on localhost:3000/)).toBeInTheDocument();
    expect(screen.getByText(/hidden or deleted since the backup come back/)).toBeInTheDocument();

    const importButton = screen.getByRole('button', { name: 'Import into localhost:3000' });
    expect(importButton).toBeDisabled();

    await confirmAndImport('restore from 2027-01-01');

    expect(await screen.findByText('Everything in the backup was restored.')).toBeInTheDocument();
    const calls = importCalls(fetchMock);
    expect(calls).toHaveLength(1);
    const [input, init] = calls[0] ?? [''];
    expect(requestUrl(input)).toContain('reason=restore+from+2027-01-01');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['content-type']).toBe('application/zip');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer access-token');
    expect(init?.body).toBeInstanceOf(Blob);
    const table = screen.getByRole('table');
    expect(within(table).getByRole('rowheader', { name: 'Custom assets' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: 'Soundtracks' })).toBeInTheDocument();
  });

  it('sends no reason when none was given', async () => {
    const fetchMock = stubFetch({ onImport: () => Response.json(report()) });
    renderPage();
    await pickFile(await backupZip());
    await confirmAndImport();
    await screen.findByText('Everything in the backup was restored.');
    expect(requestUrl(importCalls(fetchMock)[0]?.[0] ?? '')).not.toContain('reason');
  });

  it('does not call a 200 with failed entries a success, and lists every failure with its reason', async () => {
    stubFetch({
      onImport: () =>
        Response.json(
          report({
            failed: [{ slug: 'broken-office', reason: 'layout.json is not valid JSON' }],
            assets: { created: 0, updated: 0, failed: [{ id: 'chair-1', reason: 'belongs to someone else here' }] },
          }),
        ),
    });
    renderPage();
    await pickFile(await backupZip());
    await confirmAndImport();

    expect(await screen.findByText(/Not everything was restored: 2 entries failed/)).toBeInTheDocument();
    expect(screen.queryByText('Everything in the backup was restored.')).not.toBeInTheDocument();
    expect(screen.getByText('broken-office')).toBeInTheDocument();
    expect(screen.getByText(/layout.json is not valid JSON/)).toBeInTheDocument();
    expect(screen.getByText('chair-1')).toBeInTheDocument();
    expect(screen.getByText(/belongs to someone else here/)).toBeInTheDocument();
  });

  it('imports a backup from before assets and soundtracks were included', async () => {
    const fetchMock = stubFetch({
      onImport: () => Response.json(report({ assets: EMPTY_KIND, soundtracks: EMPTY_KIND })),
    });
    renderPage();
    await pickFile(await backupZip({ version: 1 }));
    expect(await screen.findByText(/made before custom assets and soundtracks were backed up/)).toBeInTheDocument();
    await confirmAndImport();
    expect(await screen.findByText('Everything in the backup was restored.')).toBeInTheDocument();
    expect(importCalls(fetchMock)).toHaveLength(1);
  });

  it('says so when an older API imported only the layouts', async () => {
    stubFetch({ onImport: () => Response.json({ schemaVersion: 1, created: 1, updated: 0, failed: [] }) });
    renderPage();
    await pickFile(await backupZip());
    await confirmAndImport();
    expect(await screen.findByText(/Only the layouts were restored/)).toBeInTheDocument();
  });

  it('explains a refusal for an account that is not an admin', async () => {
    stubFetch({
      onImport: () => Response.json({ error: 'forbidden', message: 'Admin only.' }, { status: 403 }),
    });
    renderPage();
    await pickFile(await backupZip());
    await confirmAndImport();
    expect(await screen.findByText(/not an admin.*Nothing was imported/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it.each([
    [401, { error: 'unauthorized', message: 'Expired.' }, /session has expired/],
    [413, { error: 'payload_too_large', message: 'Too large.' }, /larger than this API accepts/],
    [400, { error: 'bad_request', message: 'This backup has version 3, but this API only knows versions up to 2.' }, /newer version of the API/],
  ])('explains a %i', async (status, body, message) => {
    stubFetch({ onImport: () => Response.json(body, { status }) });
    renderPage();
    await pickFile(await backupZip());
    await confirmAndImport();
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it('does not blame the API version for a 400 that is about something else', async () => {
    stubFetch({
      onImport: () => Response.json({ error: 'bad_request', message: 'manifest.json in this zip does not say which backup version it is.' }, { status: 400 }),
    });
    renderPage();
    await pickFile(await backupZip());
    await confirmAndImport();
    expect(await screen.findByText(/The API refused this zip: manifest.json in this zip does not say/)).toBeInTheDocument();
    expect(screen.queryByText(/newer version of the API/)).not.toBeInTheDocument();
  });

  it('refuses a manifest that names no backup version before sending it', async () => {
    const fetchMock = stubFetch();
    renderPage();
    await pickFile(await backupZip({ version: null }));
    expect(await screen.findByText(/does not say which backup version it is/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Import into/ })).not.toBeInTheDocument();
    expect(importCalls(fetchMock)).toHaveLength(0);
  });

  it('refuses GitHub’s download, which has backup.zip inside another zip', async () => {
    const fetchMock = stubFetch();
    const outer = zipSync({ 'backup.zip': new Uint8Array(backupBytes({})) });
    renderPage();
    await pickFile(new File([outer.buffer], 'backup (1).zip'));
    expect(await screen.findByText(/holds another zip.*unpack it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Import into/ })).not.toBeInTheDocument();
    expect(importCalls(fetchMock)).toHaveLength(0);
  });

  it('refuses a file that is not a zip', async () => {
    stubFetch();
    renderPage();
    await pickFile(new File(['not a zip'], 'backup.zip'));
    expect(await screen.findByText(/not a zip/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Import into/ })).not.toBeInTheDocument();
  });

  it('warns about a newer backup version and assets the backup left out', async () => {
    stubFetch();
    renderPage();
    await pickFile(await backupZip({ version: 3, omitted: 2 }));
    expect(await screen.findByText(/has version 3, newer than this page knows/)).toBeInTheDocument();
    expect(screen.getByText(/left out 2 assets/)).toBeInTheDocument();
  });

  it('shows an unknown date for a hand-made zip without a manifest', async () => {
    stubFetch();
    renderPage();
    await pickFile(await backupZip({ version: 1, manifest: false }));
    expect(await screen.findByText(/Unknown: the zip has no manifest.json/)).toBeInTheDocument();
  });

  it('prevents a second import while one is running', async () => {
    let finish: (response: Response) => void = () => undefined;
    const fetchMock = stubFetch({ onImport: () => new Promise<Response>((resolve) => { finish = resolve; }) });
    renderPage();
    await pickFile(await backupZip());
    await confirmAndImport();

    const running = await screen.findByRole('button', { name: /Importing/ });
    expect(running).toBeDisabled();
    fireEvent.click(running);
    expect(screen.getByLabelText('Backup zip')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Download current backup' })).toBeDisabled();
    expect(importCalls(fetchMock)).toHaveLength(1);

    finish(Response.json(report()));
    expect(await screen.findByText('Everything in the backup was restored.')).toBeInTheDocument();
    expect(importCalls(fetchMock)).toHaveLength(1);
  });

  it('downloads a current backup with the admin session', async () => {
    const createObjectURL = vi.fn(() => 'blob:backup');
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const fetchMock = stubFetch({
      onDownload: () => new Response(new Blob(['zip']), { headers: { 'content-type': 'application/zip' } }),
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Download current backup' }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([input]) => requestUrl(input).endsWith('/api/v1/admin/backup'));
    expect((call?.[1]?.headers as Record<string, string>).authorization).toBe('Bearer access-token');
    expect(createObjectURL).toHaveBeenCalled();
  });

  it('asks for one backup at a time, even for two clicks in the same frame', async () => {
    let finish: (response: Response) => void = () => undefined;
    const fetchMock = stubFetch({ onDownload: () => new Promise<Response>((resolve) => { finish = resolve; }) });
    renderPage();
    const button = await screen.findByRole('button', { name: 'Download current backup' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByRole('button', { name: 'Preparing backup…' })).toBeDisabled();
    expect(fetchMock.mock.calls.filter(([input]) => requestUrl(input).endsWith('/api/v1/admin/backup'))).toHaveLength(1);
    finish(Response.json({ error: 'conflict', message: 'busy' }, { status: 409 }));
    expect(await screen.findByText(/Another backup is being made/)).toBeInTheDocument();
  });

  it('explains a download refused while another backup is being made', async () => {
    stubFetch({ onDownload: () => Response.json({ error: 'conflict', message: 'busy' }, { status: 409 }) });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Download current backup' }));
    expect(await screen.findByText(/Another backup is being made/)).toBeInTheDocument();
  });

  it('is not available to someone who is not an admin', async () => {
    const fetchMock = stubFetch({ role: 'user' });
    render(
      <MemoryRouter initialEntries={['/admin/backup']}>
        <ThemeProvider>
          <AuthProvider><App /></AuthProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText('This page is for admins only.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Backup zip')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => requestUrl(input).includes('/admin/backup'))).toBe(false);
  });

  it('is not available to a logged-out visitor', () => {
    location.hash = '';
    stubFetch();
    render(
      <MemoryRouter initialEntries={['/admin/backup']}>
        <ThemeProvider>
          <AuthProvider><App /></AuthProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    return expect(screen.findByText('Log in with Discord to use this page.')).resolves.toBeInTheDocument();
  });

  it('renders at /admin/backup for an admin', async () => {
    stubFetch();
    render(
      <MemoryRouter initialEntries={['/admin/backup']}>
        <ThemeProvider>
          <AuthProvider><App /></AuthProvider>
        </ThemeProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Backups' })).toBeInTheDocument();
  });
});
