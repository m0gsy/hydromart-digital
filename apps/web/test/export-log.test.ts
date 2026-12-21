import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A file the app builds in the browser never reaches a server, so the server cannot say it left. The one
 * place every file is saved (`downloadBlob`) tells the audit trail instead: who took what, as which kind of
 * file, and how many rows. Staff only (the route is closed to customers); a failure to write the entry must
 * never read as a failed download.
 */
const { post, saveFile } = vi.hoisted(() => ({ post: vi.fn(), saveFile: vi.fn(() => true) }));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, api: { ...actual.api, post } };
});
vi.mock('@/lib/platform', async () => {
  const actual = await vi.importActual<typeof import('@/lib/platform')>('@/lib/platform');
  return { ...actual, saveFile };
});

import { downloadBlob, downloadCsv } from '@/lib/csv';
import { recordBrowserExport } from '@/lib/export-log';
import { loadSessionCapabilities } from '@/lib/roles';
import { downloadXlsx } from '@/lib/xlsx';

const signIn = (role: string | null) => loadSessionCapabilities(role, role ? [] : null);
const settle = () => vi.waitFor(() => expect(post).toHaveBeenCalled());

beforeEach(() => {
  post.mockReset().mockResolvedValue({});
  saveFile.mockClear().mockReturnValue(true);
  signIn('KEPALA_DEPOT');
});

describe('recordBrowserExport', () => {
  it('says what was taken, as which kind of file, and by how many rows', async () => {
    await recordBrowserExport('pendapatan-depot-2026-12-01_2026-12-21.csv', { rowCount: 41 });
    expect(post).toHaveBeenCalledWith(
      '/admin/api/v1/export-logs',
      { dataset: 'pendapatan-depot-2026-12-01_2026-12-21', format: 'CSV', rowCount: 41 },
      true,
    );
  });

  it('names the three kinds of file the log knows, and nothing else', async () => {
    await recordBrowserExport('a.xlsx');
    await recordBrowserExport('a.pdf');
    await recordBrowserExport('a.csv');
    expect(post.mock.calls.map((c) => c[1].format)).toEqual(['XLSX', 'PDF', 'CSV']);
    post.mockClear();
    await recordBrowserExport('a.png');
    await recordBrowserExport('bukti.jpg');
    await recordBrowserExport('noextension');
    expect(post).not.toHaveBeenCalled();
  });

  it('uses the name the screen gave the data, bounded, and a row count that makes sense', async () => {
    await recordBrowserExport('x.csv', { dataset: 'Pendapatan per depot', rowCount: 7.9 });
    await recordBrowserExport('x.csv', { dataset: 'd'.repeat(500), rowCount: -3 });
    expect(post.mock.calls[0]![1]).toEqual({ dataset: 'Pendapatan per depot', format: 'CSV', rowCount: 7 });
    expect(post.mock.calls[1]![1].dataset).toHaveLength(200);
    expect(post.mock.calls[1]![1].rowCount).toBe(0);
  });

  it('is for staff: a customer, or nobody, files nothing (the route would refuse)', async () => {
    signIn('CUSTOMER');
    await recordBrowserExport('data-saya.csv');
    signIn(null);
    await recordBrowserExport('data-saya.csv');
    expect(post).not.toHaveBeenCalled();
  });

  it('never lets a failed entry read as a failed download', async () => {
    post.mockRejectedValue(new Error('403'));
    await expect(recordBrowserExport('a.csv')).resolves.toBeUndefined();
  });
});

describe('the one place every file is saved', () => {
  it('files a CSV with its row count, not counting the header', async () => {
    downloadCsv('laporan.csv', 'a,b\n1,2\n3,4\n');
    expect(saveFile).toHaveBeenCalled();
    await settle();
    expect(post.mock.calls[0]![1]).toEqual({ dataset: 'laporan', format: 'CSV', rowCount: 2 });
  });

  it('files a spreadsheet with its row count', async () => {
    await downloadXlsx('stok.xlsx', ['a'], [['1'], ['2'], ['3']], 'Stok');
    await settle();
    expect(post.mock.calls[0]![1]).toEqual({ dataset: 'stok', format: 'XLSX', rowCount: 3 });
  });

  it('files a blob saved by name, and takes the dataset a screen gives it', async () => {
    downloadBlob('x.pdf', new Blob(['%PDF'], { type: 'application/pdf' }), { dataset: 'Pendapatan per depot', rowCount: 12 });
    await settle();
    expect(post.mock.calls[0]![1]).toEqual({ dataset: 'Pendapatan per depot', format: 'PDF', rowCount: 12 });
  });
});
