import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);

describe('Firebase Admin runtime', () => {
  it('loads Auth when Node cannot require an ES module', () => {
    const result = spawnSync(
      process.execPath,
      [
        '--no-experimental-require-module',
        '--input-type=module',
        '-e',
        "await import('firebase-admin/app'); await import('firebase-admin/auth');",
      ],
      { encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
  });

  it('resolves jose as CommonJS for jwks-rsa', () => {
    const fromJwks = createRequire(require.resolve('jwks-rsa'));
    expect(fromJwks.resolve('jose')).toMatch(/jose\/dist\/node\/cjs\//);
  });

  it('turns a Firebase RSA JWK into a public key without jose v6', async () => {
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    const { retrieveSigningKeys } = require('jwks-rsa/src/utils.js');
    const keys = await retrieveSigningKeys([{ ...jwk, use: 'sig', alg: 'RS256', kid: 'fixture' }]);
    expect(keys).toHaveLength(1);
    expect(keys[0].getPublicKey()).toMatch(/BEGIN PUBLIC KEY/);
  });
});
