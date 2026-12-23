import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';

import { GatewayConfigService } from '../../src/config/gateway-config.service';
import { resolveRoute } from '../../src/routing/route-table';

// The AI web calls HD only through the paths in contracts/ai-v1. A path whose first segment the
// gateway does not know answers 404 in production even when the service behind it is fine: that
// happened with /depot (27 Nov 2026) and would have happened with /order. This guard fails the
// build instead.
const CONTRACTS = join(__dirname, '../../../../contracts/ai-v1');

const anyUpstream = {
  get: (_key: string, def?: unknown) => def,
  getOrThrow: () => 'http://upstream:1',
} as unknown as ConfigService;

function contractPaths(): string[] {
  return readdirSync(CONTRACTS)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      const doc = JSON.parse(readFileSync(join(CONTRACTS, f), 'utf8')) as { paths?: Record<string, unknown> };
      return Object.keys(doc.paths ?? {});
    });
}

describe('contracts/ai-v1 paths reach a service through the gateway', () => {
  const upstreams = new GatewayConfigService(anyUpstream).upstreams();
  const paths = contractPaths();

  it('reads the contract folder', () => {
    expect(paths.length).toBeGreaterThan(0);
    expect(paths).toContain('/order/api/v1/machine/orders/by-phone');
  });

  it.each(paths)('%s starts with a segment the gateway routes', (path) => {
    expect(resolveRoute(path, upstreams)).not.toBeNull();
  });
});
