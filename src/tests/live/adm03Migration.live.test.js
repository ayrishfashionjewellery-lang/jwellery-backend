import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { runAdm03Migration } from '../../../scripts/prepare-adm03-storage.mjs';

function captureStream() {
  const lines = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString());
      callback();
    },
  });
  return { stream, text: () => lines.join('') };
}

describe('ADM-03 additive storage migration script', () => {
  const dbName = `adm03_mig_${randomUUID().replaceAll('-', '')}_test`;
  let uri;

  beforeAll(() => {
    const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    uri = base.replace(/[^/]+$/, dbName);
  });

  afterAll(async () => {
    await mongoose.connect(uri, { directConnection: true, autoIndex: false, autoCreate: false });
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('runs read-only --plan cleanly, applies idempotently, rejects mismatched DB, and requires approval flag for ayra_production', async () => {
    const envSource = { NODE_ENV: 'test', MONGODB_URI: uri, MONGODB_DB_NAME: dbName };

    await expect(
      runAdm03Migration({
        action: '--plan',
        expectedDatabase: 'wrong_db_name',
        envSource,
        output: captureStream().stream,
      }),
    ).rejects.toThrow(/does not match/);

    await expect(
      runAdm03Migration({
        action: '--apply',
        expectedDatabase: 'ayra_production',
        envSource,
        output: captureStream().stream,
      }),
    ).rejects.toThrow(/--confirm-approved-migration/);

    const planOut = captureStream();
    const plan = await runAdm03Migration({
      action: '--plan',
      expectedDatabase: dbName,
      envSource,
      output: planOut.stream,
    });
    expect(plan.pendingCount).toBe(10);
    expect(plan.appliedCount).toBe(0);
    expect(planOut.text()).toContain('pending promotions.adm03_coupon_code');

    const applyFirst = await runAdm03Migration({
      action: '--apply',
      expectedDatabase: dbName,
      envSource,
      output: captureStream().stream,
    });
    expect(applyFirst.appliedCount).toBe(10);

    const applySecond = await runAdm03Migration({
      action: '--apply',
      expectedDatabase: dbName,
      envSource,
      output: captureStream().stream,
    });
    expect(applySecond.pendingCount).toBe(0);
    expect(applySecond.appliedCount).toBe(0);
  });
});
