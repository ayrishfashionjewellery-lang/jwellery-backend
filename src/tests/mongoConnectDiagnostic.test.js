import { describe, expect, it } from 'vitest';

import { describeMongoConnectFailure } from '../utils/mongoConnectDiagnostic.js';

const SECRET_URI = 'mongodb+srv://shop-user:s3cret%40pass@cluster0.example.net/ayra_production';
const RAW_URI = 'mongodb://shop-user:p@ss:word@cluster0.example.net/ayra_production';

function namedError(name, message, extra = {}) {
  const error = new Error(message);
  error.name = name;
  Object.assign(error, extra);
  return error;
}

function assertNoSecrets(diagnostic) {
  const serialized = JSON.stringify(diagnostic);
  expect(serialized).not.toContain('s3cret');
  expect(serialized).not.toContain('shop-user');
  expect(serialized).not.toContain('p@ss');
  expect(serialized).not.toContain('p%40ss');
  expect(serialized).not.toContain('mongodb');
  expect(serialized).not.toContain('cluster0');
  expect(serialized).not.toContain('@');
}

const context = {
  durationMs: 2000,
  databaseName: 'ayra_production',
  serverSelectionTimeoutMS: 3500,
  connectTimeoutMS: 3500,
  readyState: 0,
};

describe('describeMongoConnectFailure', () => {
  it('classifies authentication failures without the credential text', () => {
    const error = namedError('MongoServerError', `Authentication failed on ${SECRET_URI}`, {
      code: 18,
      codeName: 'AuthenticationFailed',
    });

    const diagnostic = describeMongoConnectFailure(error, context);

    expect(diagnostic).toMatchObject({
      errorType: 'MongoServerError',
      errorCode: 18,
      codeName: 'AuthenticationFailed',
      reason: 'authentication',
      durationMs: 2000,
      databaseName: 'ayra_production',
      serverSelectionTimeoutMS: 3500,
      connectTimeoutMS: 3500,
      readyState: 0,
      selectionFailure: null,
    });
    assertNoSecrets(diagnostic);
  });

  it('classifies DNS failures from the syscall and code', () => {
    const error = namedError('MongoNetworkError', `getaddrinfo ENOTFOUND ${SECRET_URI}`, {
      code: 'ENOTFOUND',
      syscall: 'getaddrinfo',
    });

    expect(describeMongoConnectFailure(error, context)).toMatchObject({
      errorType: 'MongoNetworkError',
      errorCode: 'ENOTFOUND',
      reason: 'dns',
    });
    assertNoSecrets(describeMongoConnectFailure(error, context));
  });

  it('classifies network timeouts', () => {
    const error = namedError('MongoNetworkError', `connection ${RAW_URI} timed out`, {
      code: 'ETIMEDOUT',
    });

    expect(describeMongoConnectFailure(error, context).reason).toBe('network_timeout');
    assertNoSecrets(describeMongoConnectFailure(error, context));
  });

  it('classifies TLS failures nested under server selection', () => {
    const tls = namedError(
      'MongoNetworkError',
      `SSL handshake failed for ${RAW_URI}`,
      { code: 'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR' },
    );
    const error = namedError(
      'MongoServerSelectionError',
      `Server selection failed for ${SECRET_URI}`,
    );
    error.reason = {
      type: 'ReplicaSetNoPrimary',
      servers: new Map([['secret-host:27017', { error: tls }]]),
    };

    const diagnostic = describeMongoConnectFailure(error, context);

    expect(diagnostic.reason).toBe('tls');
    expect(diagnostic.selectionFailure).toBe('tls');
    expect(diagnostic.causes.map((cause) => cause.reason)).toContain('tls');
    assertNoSecrets(diagnostic);
  });

  it('classifies a server selection timeout and keeps the configured timeout separate from the message', () => {
    const error = namedError(
      'MongoServerSelectionError',
      `Server selection timed out after 2000 ms using ${SECRET_URI}`,
    );

    const diagnostic = describeMongoConnectFailure(error, {
      ...context,
      serverSelectionTimeoutMS: 3500,
    });

    expect(diagnostic.reason).toBe('server_selection_timeout');
    expect(diagnostic.selectionFailure).toBe('server_selection_timeout');
    expect(diagnostic.serverSelectionTimeoutMS).toBe(3500);
    assertNoSecrets(diagnostic);
  });

  it('reports an underlying DNS cause for a server selection error', () => {
    const cause = namedError('MongoNetworkError', `querySrv ETIMEOUT ${SECRET_URI}`, {
      code: 'ETIMEOUT',
      syscall: 'querySrv',
    });
    const error = namedError('MongoServerSelectionError', 'Server selection timed out');
    error.cause = cause;

    const diagnostic = describeMongoConnectFailure(error, context);

    expect(diagnostic.reason).toBe('dns');
    expect(diagnostic.selectionFailure).toBe('dns');
    expect(diagnostic.causes[0]).toMatchObject({ errorCode: 'ETIMEOUT', reason: 'dns' });
    assertNoSecrets(diagnostic);
  });

  it('classifies database name mismatch without copying either name from the message', () => {
    const error = new Error(
      `Connected database "secret_db" does not match configured database "ayra_production" ${RAW_URI}`,
    );

    const diagnostic = describeMongoConnectFailure(error, context);

    expect(diagnostic.reason).toBe('database_mismatch');
    expect(JSON.stringify(diagnostic)).not.toContain('secret_db');
    assertNoSecrets(diagnostic);
  });

  it('classifies an invalid URI that embeds encoded or raw credentials', () => {
    const encoded = namedError(
      'MongoParseError',
      `Password contains unescaped characters in ${SECRET_URI}`,
    );
    const raw = namedError('MongoParseError', `Invalid scheme in ${RAW_URI}`);

    expect(describeMongoConnectFailure(encoded, context).reason).toBe('invalid_uri');
    expect(describeMongoConnectFailure(raw, context).reason).toBe('invalid_uri');
    assertNoSecrets(describeMongoConnectFailure(encoded, context));
    assertNoSecrets(describeMongoConnectFailure(raw, context));
  });

  it('omits missing or unsafe error properties', () => {
    expect(describeMongoConnectFailure(null, { databaseName: 'bad name', durationMs: -1 })).toMatchObject(
      {
        errorType: 'Error',
        errorCode: null,
        codeName: null,
        reason: 'unknown',
        durationMs: null,
        databaseName: null,
        selectionFailure: null,
        causes: [],
      },
    );
    expect(
      describeMongoConnectFailure(
        { name: 'password=s3cret', code: 'not a code', message: SECRET_URI },
        context,
      ).errorType,
    ).toBe('Error');
  });
});
