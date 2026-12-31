import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { JwtService } from '@nestjs/jwt';

import { userTokenKeys, verifyUserToken } from './access-token';
import { TOKEN_ALGORITHM, TOKEN_AUDIENCE, TOKEN_ISSUER } from './token-claims';

/*
 * The scripts that need a login of their own (the seeders, the load harness, the UAT harness) get it
 * from scripts/lib/login-token.mjs, and that one has to sign what the guard checks.
 *
 * Nothing imports those scripts, so no compile error and no unit test notices when the guard asks for
 * more. Each used to sign its own: when AUTH-5 added `iss` and `aud`, the UAT harness, which only runs
 * monthly, kept the old shape for weeks and then died on its first call with "Invalid or expired
 * access token", which reads like a fault in the product and cost an afternoon.
 */
const ROOT = resolve(__dirname, '../../../..');
const HELPER = 'scripts/lib/login-token.mjs';

function scripts(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === 'node_modules' || e.name.startsWith('_prev') ? [] : scripts(path);
    return /\.(mjs|cjs|js)$/.test(e.name) ? [path] : [];
  });
}

const source = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const files = ['scripts', '.uat', 'test/integration'].flatMap(scripts);

/** What the helper hands a script that runs with `env`. */
function minted(env: Record<string, string>) {
  const code = `import(${JSON.stringify(pathToFileURL(join(ROOT, HELPER)).href)}).then((m) =>
    process.stdout.write(m.loginToken({ sub: 'script-1', role: 'SUPER_ADMIN', depotId: 'depot-1' })))`;
  return spawnSync(process.execPath, ['-e', code], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
}

describe('scripts that need a login token', () => {
  it('all take it from the one helper (a wrong path must not turn this into a test of nothing)', () => {
    expect(files.filter((f) => /\bloginToken\(/.test(source(f))).length).toBeGreaterThanOrEqual(16);
    expect(files.filter((f) => /alg: '(HS|ES)256'/.test(source(f)))).toEqual([HELPER]);
  });

  it('get one signed by the key pair, as auth-service signs a person’s', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { stdout } = minted({
      ACCESS_TOKEN_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      JWT_ACCESS_SECRET: 'not-used-when-there-is-a-key-pair',
    });
    const keys = userTokenKeys(publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
    expect(verifyUserToken(stdout, keys)).toEqual({
      sub: 'script-1',
      role: 'SUPER_ADMIN',
      phone: '+620000000000',
      depotId: 'depot-1',
    });
  });

  it('get one signed with the shared secret on a machine without key files, and none with neither', async () => {
    const none = 'no-such-folder';
    const { stdout } = minted({ SERVICE_KEYS_DIR: none, JWT_ACCESS_SECRET: 'shared' });
    await expect(
      new JwtService({}).verifyAsync(stdout, {
        secret: 'shared',
        issuer: TOKEN_ISSUER,
        audience: TOKEN_AUDIENCE,
        algorithms: [TOKEN_ALGORITHM],
      }),
    ).resolves.toMatchObject({ sub: 'script-1', role: 'SUPER_ADMIN' });

    const refused = minted({ SERVICE_KEYS_DIR: none });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('service-keys.cjs');
  });
});
