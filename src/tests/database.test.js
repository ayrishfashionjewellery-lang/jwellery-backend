import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import {
  atlasAuthSourceConflict,
  createDatabase,
  resolveSrvAuthOptions,
} from '../config/database.js';
import { redactConnectionStrings } from '../utils/redact.js';

import { silentLogger } from './helpers.js';

/** Minimal stand-in for mongoose: these are unit tests, not live MongoDB integration tests. */
function fakeMongoose({ readyState = 0, ping = vi.fn().mockResolvedValue({ ok: 1 }) } = {}) {
  const connection = Object.assign(new EventEmitter(), {
    readyState,
    db: { admin: () => ({ ping }) },
  });
  return {
    connection,
    connect: vi.fn(async () => {
      connection.readyState = 1;
    }),
    disconnect: vi.fn(async () => {
      connection.readyState = 0;
    }),
  };
}

const baseOptions = { serverSelectionTimeoutMS: 1000, maxPoolSize: 5, logger: silentLogger };

describe('createDatabase (mocked driver)', () => {
  it('skips connecting when no URI is configured', async () => {
    const mongooseInstance = fakeMongoose();
    const database = createDatabase({ ...baseOptions, uri: undefined, mongooseInstance });

    await expect(database.connect()).resolves.toBe(false);
    expect(mongooseInstance.connect).not.toHaveBeenCalled();
    await expect(database.checkHealth()).resolves.toBe(false);
  });

  it('connects with explicit timeout and pool options', async () => {
    const mongooseInstance = fakeMongoose();
    const uri = 'mongodb://localhost:27017/jewellery_test';
    const database = createDatabase({ ...baseOptions, uri, mongooseInstance });

    await database.connect();

    expect(mongooseInstance.connect).toHaveBeenCalledWith(
      uri,
      expect.objectContaining({
        serverSelectionTimeoutMS: 1000,
        connectTimeoutMS: 1000,
        maxPoolSize: 5,
        minPoolSize: 0,
        autoIndex: false,
        autoCreate: false,
      }),
    );
  });

  it('shares one connection attempt across callers and reuses the established pool', async () => {
    const mongooseInstance = fakeMongoose();
    const database = createDatabase({ ...baseOptions, uri: 'mongodb://x', mongooseInstance });

    await expect(Promise.all([database.connect(), database.connect()])).resolves.toEqual([
      true,
      true,
    ]);
    await expect(database.connect()).resolves.toBe(true);
    expect(mongooseInstance.connect).toHaveBeenCalledOnce();
    expect(mongooseInstance.connection.listenerCount('connected')).toBe(1);
  });

  it('clears a failed attempt so callers can retry', async () => {
    const mongooseInstance = fakeMongoose();
    mongooseInstance.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const database = createDatabase({ ...baseOptions, uri: 'mongodb://x', mongooseInstance });

    await expect(database.connect()).rejects.toThrow();
    await expect(database.connect()).resolves.toBe(true);
    expect(mongooseInstance.connect).toHaveBeenCalledTimes(2);
  });

  it('propagates connection failures to the caller', async () => {
    const mongooseInstance = fakeMongoose();
    mongooseInstance.connect.mockRejectedValue(new Error('ECONNREFUSED'));
    const database = createDatabase({ ...baseOptions, uri: 'mongodb://x', mongooseInstance });

    await expect(database.connect()).rejects.toThrow('ECONNREFUSED');
  });

  it('records a credential-free diagnostic when the driver embeds a connection string', async () => {
    const mongooseInstance = fakeMongoose();
    const failure = new Error(
      'Authentication failed for mongodb+srv://shop-user:s3cret%40pass@cluster0.example.net/ayra_production',
    );
    failure.name = 'MongoServerError';
    failure.code = 18;
    failure.codeName = 'AuthenticationFailed';
    mongooseInstance.connect.mockRejectedValue(failure);
    const database = createDatabase({
      ...baseOptions,
      uri: 'mongodb+srv://shop-user:s3cret%40pass@cluster0.example.net/ayra_production',
      dbName: 'ayra_production',
      mongooseInstance,
    });

    await expect(database.connect()).rejects.toThrow('Authentication failed');

    const serialized = JSON.stringify(database.lastConnectDiagnostic);
    expect(database.lastConnectDiagnostic).toMatchObject({
      errorType: 'MongoServerError',
      errorCode: 18,
      codeName: 'AuthenticationFailed',
      reason: 'authentication',
      databaseName: 'ayra_production',
      serverSelectionTimeoutMS: 1000,
      connectTimeoutMS: 1000,
      readyState: 0,
    });
    expect(serialized).not.toContain('s3cret');
    expect(serialized).not.toContain('shop-user');
    expect(serialized).not.toContain('mongodb');
  });

  it('is healthy only when connected and the ping succeeds', async () => {
    const database = createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: fakeMongoose({ readyState: 1 }),
    });

    await expect(database.checkHealth()).resolves.toBe(true);
  });

  it.each([
    ['disconnected', { readyState: 0 }],
    ['connecting', { readyState: 2 }],
    ['ping fails', { readyState: 1, ping: vi.fn().mockRejectedValue(new Error('x')) }],
    ['ping hangs', { readyState: 1, ping: vi.fn(() => new Promise(() => {})) }],
  ])('is unhealthy when %s', async (_label, state) => {
    const database = createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: fakeMongoose(state),
    });

    await expect(database.checkHealth({ timeoutMs: 20 })).resolves.toBe(false);
  });

  it('disconnects only when a connection exists', async () => {
    const idle = fakeMongoose();
    await createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: idle,
    }).disconnect();
    expect(idle.disconnect).not.toHaveBeenCalled();

    const open = fakeMongoose({ readyState: 1 });
    await createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: open,
    }).disconnect();
    expect(open.disconnect).toHaveBeenCalledOnce();
  });

  it('passes explicit dbName and refuses connected database mismatch', async () => {
    const matched = fakeMongoose();
    matched.connect.mockImplementation(async () => {
      matched.connection.readyState = 1;
      matched.connection.db.databaseName = 'ayra_production';
    });
    const db = createDatabase({
      ...baseOptions,
      uri: 'mongodb+srv://cluster.example.net/?retryWrites=true',
      dbName: 'ayra_production',
      mongooseInstance: matched,
    });
    expect(db.dbName).toBe('ayra_production');
    await expect(db.connect()).resolves.toBe(true);
    expect(matched.connect).toHaveBeenCalledWith(
      'mongodb+srv://cluster.example.net/?retryWrites=true',
      expect.objectContaining({ dbName: 'ayra_production', authSource: 'admin' }),
    );

    const wrong = fakeMongoose();
    wrong.connect.mockImplementation(async () => {
      wrong.connection.readyState = 1;
      wrong.connection.db.databaseName = 'test';
    });
    const mismatchedDb = createDatabase({
      ...baseOptions,
      uri: 'mongodb+srv://cluster.example.net/?retryWrites=true',
      dbName: 'ayra_production',
      mongooseInstance: wrong,
    });
    await expect(mismatchedDb.connect()).rejects.toThrow(/does not match configured database/);
    expect(wrong.disconnect).toHaveBeenCalledOnce();
  });
});

describe('resolveSrvAuthOptions', () => {
  it('authenticates an Atlas SRV URI against admin only when authSource is absent', () => {
    expect(resolveSrvAuthOptions('mongodb+srv://cluster.example.net/ayra_production')).toEqual({
      authSource: 'admin',
    });
    expect(
      resolveSrvAuthOptions(
        'mongodb+srv://cluster.example.net/ayra_production?retryWrites=true&w=majority',
      ),
    ).toEqual({ authSource: 'admin' });
  });

  it('preserves an explicit authSource, including one that conflicts with Atlas', () => {
    const conflicting =
      'mongodb+srv://user:s3cret@cluster.example.net/ayra_production?retryWrites=true&authSource=ayra_production';
    expect(resolveSrvAuthOptions(conflicting)).toEqual({});
    expect(atlasAuthSourceConflict(conflicting)).toMatch(/authenticate against admin/);
    expect(atlasAuthSourceConflict(conflicting)).not.toContain('s3cret');
    expect(atlasAuthSourceConflict(conflicting)).not.toContain('ayra_production');
    expect(
      resolveSrvAuthOptions('mongodb+srv://cluster.example.net/ayra_production?authSource=admin'),
    ).toEqual({});
    expect(
      atlasAuthSourceConflict('mongodb+srv://cluster.example.net/ayra_production?authSource=admin'),
    ).toBeNull();
    expect(
      resolveSrvAuthOptions(
        'mongodb+srv://cluster.example.net/ayra_production?authSource=$external',
      ),
    ).toEqual({});
    expect(
      resolveSrvAuthOptions('mongodb+srv://cluster.example.net/ayra_production?authSource=operator_db'),
    ).toEqual({});
    expect(resolveSrvAuthOptions('mongodb://127.0.0.1:27017/ayra_production')).toEqual({});
    expect(atlasAuthSourceConflict('mongodb://127.0.0.1:27017/ayra_production?authSource=app')).toBeNull();
  });

  it('makes the driver authenticate to admin while still selecting ayra_production', async () => {
    const { MongoClient } = await import('mongodb');
    const uri =
      'mongodb+srv://shop-user:s3cret%40pass@cluster0.example.net/ayra_production?retryWrites=true';
    const client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 200,
      dbName: 'ayra_production',
      ...resolveSrvAuthOptions(uri),
    });
    expect(client.options.credentials.source).toBe('admin');
    expect(client.options.dbName).toBe('ayra_production');
  });
});

describe('redactConnectionStrings', () => {
  it('removes credentials from MongoDB URIs', () => {
    expect(
      redactConnectionStrings('failed: mongodb+srv://shop:s3cret@cluster0.example.net/app'),
    ).toBe('failed: mongodb+srv://[REDACTED]@cluster0.example.net/app');
  });
});
