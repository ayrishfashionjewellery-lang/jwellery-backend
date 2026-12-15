import mongoose from 'mongoose';

import { describeMongoConnectFailure } from '../utils/mongoConnectDiagnostic.js';

const READY_STATE_CONNECTED = 1;
const DEFAULT_PING_TIMEOUT_MS = 2000;

const ATLAS_AUTH_SOURCES = new Set(['admin', '$external']);

/** The query value, or `undefined` when the URI does not set authSource. Never returns the URI. */
export function explicitAuthSource(uri) {
  if (typeof uri !== 'string' || !uri.includes('?')) return undefined;
  const query = uri.split('#', 1)[0].split('?')[1] ?? '';
  const entry = query.split('&').find((part) => /^authSource=/i.test(part));
  if (!entry) return undefined;
  try {
    return decodeURIComponent(entry.slice(entry.indexOf('=') + 1));
  } catch {
    return '';
  }
}

/**
 * Atlas SCRAM users authenticate against `admin`. When an SRV URI omits authSource, the
 * driver would otherwise use the selected database. An explicit authSource is preserved.
 * Non-SRV URIs are unchanged.
 */
export function resolveSrvAuthOptions(uri) {
  if (typeof uri !== 'string' || !/^mongodb\+srv:\/\//i.test(uri)) return {};
  if (explicitAuthSource(uri) !== undefined) return {};
  return { authSource: 'admin' };
}

/**
 * Safe validation message when an explicit SRV authSource is not the Atlas admin database
 * or `$external`. The supplied source is not included.
 */
export function atlasAuthSourceConflict(uri) {
  if (typeof uri !== 'string' || !/^mongodb\+srv:\/\//i.test(uri)) return null;
  const specified = explicitAuthSource(uri);
  if (specified === undefined || ATLAS_AUTH_SOURCES.has(specified)) return null;
  return (
    'explicit authSource conflicts with Atlas authentication. Atlas database users ' +
    'authenticate against admin. Remove authSource or set it to admin; do not use the ' +
    'application database as the authentication source'
  );
}

// Reject unknown filter fields rather than risk broadening a query. Only use server-built filters.
mongoose.set('strictQuery', 'throw');
mongoose.set('sanitizeFilter', true);

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Database ping timed out')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Owns the MongoDB connection lifecycle. The connection string is never logged.
 * `mongooseInstance` is injectable so lifecycle and readiness logic can be unit tested.
 */
export function createDatabase({
  uri,
  dbName,
  serverSelectionTimeoutMS,
  maxPoolSize,
  autoIndex = false,
  directConnection = false,
  logger,
  mongooseInstance = mongoose,
}) {
  const { connection } = mongooseInstance;
  let listenersAttached = false;
  let pendingConnection;
  let generation = 0;
  let lastConnectDiagnostic = null;

  function diagnosticContext(started) {
    return {
      durationMs: started === undefined ? null : Date.now() - started,
      databaseName: dbName ?? null,
      serverSelectionTimeoutMS,
      connectTimeoutMS: serverSelectionTimeoutMS,
      readyState: connection.readyState,
    };
  }

  function recordFailure(error, started) {
    lastConnectDiagnostic = describeMongoConnectFailure(error, diagnosticContext(started));
    return error;
  }

  function attachListeners() {
    if (listenersAttached) return;
    listenersAttached = true;
    connection.on('connected', () =>
      dbName ? logger.info({ dbName }, 'MongoDB connected') : logger.info('MongoDB connected'),
    );
    connection.on('disconnected', () => {
      generation++;
      logger.warn('MongoDB disconnected');
    });
    connection.on('reconnected', () => logger.info('MongoDB reconnected'));
    connection.on('error', (error) =>
      logger.error(describeMongoConnectFailure(error, diagnosticContext()), 'MongoDB error'),
    );
  }

  return {
    isConfigured: Boolean(uri),
    dbName: dbName ?? null,
    serverSelectionTimeoutMS,
    connectTimeoutMS: serverSelectionTimeoutMS,
    get readyState() {
      return connection.readyState;
    },
    get lastConnectDiagnostic() {
      return lastConnectDiagnostic;
    },
    get connectionGeneration() {
      return connection.readyState === READY_STATE_CONNECTED ? generation : null;
    },

    /** Resolves true when connected, false when no URI is configured; rejects on failure. */
    async connect() {
      if (!uri) {
        logger.warn('MONGODB_URI is not set: running without a database (readiness will be 503)');
        return false;
      }
      if (pendingConnection) return pendingConnection;
      if (connection.readyState === READY_STATE_CONNECTED) {
        if (dbName && connection.db?.databaseName && connection.db.databaseName !== dbName) {
          await mongooseInstance.disconnect().catch(() => {});
          throw recordFailure(
            new Error(
              `Connected database "${connection.db.databaseName}" does not match configured database "${dbName}"`,
            ),
            Date.now(),
          );
        }
        return true;
      }

      attachListeners();
      const started = Date.now();
      pendingConnection = mongooseInstance
        .connect(uri, {
          ...(dbName ? { dbName } : {}),
          ...resolveSrvAuthOptions(uri),
          serverSelectionTimeoutMS,
          connectTimeoutMS: serverSelectionTimeoutMS,
          maxPoolSize,
          minPoolSize: 0,
          waitQueueTimeoutMS: 3000,
          socketTimeoutMS: 15000,
          autoIndex,
          autoCreate: false,
          directConnection,
        })
        .then(async () => {
          if (dbName && connection.db?.databaseName && connection.db.databaseName !== dbName) {
            await mongooseInstance.disconnect().catch(() => {});
            throw new Error(
              `Connected database "${connection.db.databaseName}" does not match configured database "${dbName}"`,
            );
          }
          return true;
        })
        .catch((error) => {
          throw recordFailure(error, started);
        })
        .finally(() => {
          pendingConnection = undefined;
        });
      return pendingConnection;
    },

    async disconnect() {
      await pendingConnection?.catch(() => {});
      if (connection.readyState !== 0) {
        await mongooseInstance.disconnect();
        logger.info('MongoDB connection closed');
      }
    },

    /** True only if connected AND the server answers a ping within the timeout. */
    async checkHealth({ timeoutMs = DEFAULT_PING_TIMEOUT_MS } = {}) {
      if (connection.readyState !== READY_STATE_CONNECTED || !connection.db) return false;
      try {
        await withTimeout(connection.db.admin().ping({ timeoutMS: timeoutMs }), timeoutMs);
        return true;
      } catch {
        return false;
      }
    },
  };
}
