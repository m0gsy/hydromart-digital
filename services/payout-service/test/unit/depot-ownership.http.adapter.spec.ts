import { ServiceUnavailableException } from '@nestjs/common';

import { PayoutConfigService } from '../../src/config/payout-config.service';
import { DepotOwnershipHttpAdapter } from '../../src/infrastructure/http/depot-ownership.http.adapter';

/*
 * Whose a depot is decides who may approve its expense claims (owner decision 2026-12-30). Every
 * doubt is a 503, never "company depot": that reading would hand a franchise owner's money to
 * head office exactly when the system cannot tell whose it is.
 */

const DEPOT = '11111111-1111-4111-8111-111111111111';

const config = (over: Partial<Record<string, unknown>> = {}): PayoutConfigService =>
  ({
    depotServiceUrl: 'http://depot:3007',
    internalServiceKey: 'internal-key-01',
    ...over,
  }) as unknown as PayoutConfigService;

const res = (init: { status?: number; body?: unknown; throwJson?: boolean }): Response =>
  ({
    ok: (init.status ?? 200) < 400,
    status: init.status ?? 200,
    json: async () => {
      if (init.throwJson) throw new Error('bad json');
      return init.body;
    },
  }) as unknown as Response;

const fetchMock = jest.fn();

describe('DepotOwnershipHttpAdapter', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it("answers a franchise depot's owners, every one of them once, asking depot-service with the internal key", async () => {
    fetchMock.mockResolvedValue(
      res({
        body: {
          ownershipType: 'WARALABA',
          ownerId: 'o-1',
          owners: [
            { ownerId: 'o-1', sharePct: 60, isPrimary: true },
            { ownerId: 'o-2', sharePct: 40, isPrimary: false },
          ],
        },
      }),
    );

    await expect(new DepotOwnershipHttpAdapter(config()).franchiseOwnersOf(DEPOT)).resolves.toEqual([
      'o-1',
      'o-2',
    ]);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://depot:3007/api/v1/depots/internal/${DEPOT}/owner`);
    expect(init).toMatchObject({ method: 'GET', headers: { 'x-internal-key': 'internal-key-01' } });
  });

  it('counts the primary owner of a depot recorded before it could have several', async () => {
    fetchMock.mockResolvedValue(res({ body: { ownershipType: 'WARALABA', ownerId: 'o-1', owners: [] } }));
    await expect(new DepotOwnershipHttpAdapter(config()).franchiseOwnersOf(DEPOT)).resolves.toEqual(['o-1']);
  });

  it('answers an empty list for a franchise depot with no owner recorded: nobody decides, not everybody', async () => {
    fetchMock.mockResolvedValue(res({ body: { ownershipType: 'WARALABA', ownerId: null, owners: [{ ownerId: 7 }, null] } }));
    await expect(new DepotOwnershipHttpAdapter(config()).franchiseOwnersOf(DEPOT)).resolves.toEqual([]);
  });

  it('answers null for a company depot, whatever owner fields ride along', async () => {
    fetchMock.mockResolvedValue(res({ body: { ownershipType: 'HKP', ownerId: null, owners: [] } }));
    await expect(new DepotOwnershipHttpAdapter(config()).franchiseOwnersOf(DEPOT)).resolves.toBeNull();
  });

  // Owner decision 2027-01-01: a company depot's claims are its assistant supervisor's to decide.
  describe('the assistant supervisor', () => {
    const ask = (over = {}) => new DepotOwnershipHttpAdapter(config(over)).assistantOf(DEPOT);

    it('is the account recorded for the depot, or null when there is none', async () => {
      fetchMock.mockResolvedValueOnce(res({ body: { assistantSupervisorId: 'asv-1' } }));
      await expect(ask()).resolves.toBe('asv-1');
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`http://depot:3007/api/v1/depots/internal/${DEPOT}/assistant`);
      expect(init).toMatchObject({ method: 'GET', headers: { 'x-internal-key': 'internal-key-01' } });
      fetchMock.mockResolvedValueOnce(res({ body: { assistantSupervisorId: null } }));
      await expect(ask()).resolves.toBeNull();
    });

    it('is a 503 on every doubt, never "nobody"', async () => {
      await expect(ask({ depotServiceUrl: '' })).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(ask({ internalServiceKey: '' })).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(fetchMock).not.toHaveBeenCalled();
      for (const bad of [res({ status: 404, body: {} }), res({ throwJson: true }), res({ body: null }), res({ body: {} })]) {
        fetchMock.mockResolvedValueOnce(bad);
        await expect(ask()).rejects.toBeInstanceOf(ServiceUnavailableException);
      }
      fetchMock.mockRejectedValueOnce(new Error('aborted'));
      await expect(ask()).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  describe('fails closed with a 503', () => {
    it.each([
      ['the depot URL is blank', { depotServiceUrl: '' }],
      ['the internal key is blank', { internalServiceKey: '' }],
    ])('when %s (and calls nobody)', async (_why, over) => {
      await expect(new DepotOwnershipHttpAdapter(config(over)).franchiseOwnersOf(DEPOT)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      ['depot-service answers 404', res({ status: 404, body: {} })],
      ['depot-service answers 503', res({ status: 503, body: {} })],
      ['the body is not JSON', res({ throwJson: true })],
      ['the body is null', res({ body: null })],
      ['the ownership type is missing', res({ body: { owners: [{ ownerId: 'o-1' }] } })],
      ['the ownership type is one this service does not know', res({ body: { ownershipType: 'KEMITRAAN', owners: [] } })],
    ])('when %s', async (_why, response) => {
      fetchMock.mockResolvedValue(response);
      await expect(new DepotOwnershipHttpAdapter(config()).franchiseOwnersOf(DEPOT)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('when the call itself fails or times out', async () => {
      fetchMock.mockRejectedValue(new Error('aborted'));
      await expect(new DepotOwnershipHttpAdapter(config()).franchiseOwnersOf(DEPOT)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });
  });
});
