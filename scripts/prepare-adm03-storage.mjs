import { isDeepStrictEqual } from 'node:util';

import mongoose from 'mongoose';

import { loadEnv } from '../src/config/env.js';
import {
  AdminBusinessEvent,
  customerBusinessIndexes,
  Promotion,
} from '../src/models/AdminBusiness.js';
import { User } from '../src/models/User.js';
import { businessStorage } from '../src/services/admin/business/common.js';

const keyMatches = (actual, keys) =>
  isDeepStrictEqual(Object.entries(actual.key), Object.entries(keys));

const hasOptions = (actual, options = {}) =>
  Boolean(actual.unique) === Boolean(options.unique) &&
  actual.expireAfterSeconds === options.expireAfterSeconds &&
  isDeepStrictEqual(actual.partialFilterExpression, options.partialFilterExpression) &&
  !actual.sparse &&
  !actual.collation &&
  (!options.name || actual.name === options.name);

const desiredIndexes = [
  ...customerBusinessIndexes.map(({ keys, options }) => ({
    collection: User.collection,
    keys,
    options,
  })),
  ...Promotion.schema.indexes().map(([keys, options]) => ({
    collection: Promotion.collection,
    keys,
    options,
  })),
  ...AdminBusinessEvent.schema.indexes().map(([keys, options]) => ({
    collection: AdminBusinessEvent.collection,
    keys,
    options,
  })),
];

async function hasDuplicateValues(collection, keys, options = {}) {
  const fields = Object.keys(keys);
  const [result] = await collection
    .aggregate(
      [
        ...(options.partialFilterExpression ? [{ $match: options.partialFilterExpression }] : []),
        {
          $group: {
            _id: fields.map((field) => ({ $ifNull: ['$' + field, null] })),
            count: { $sum: 1 },
            malformed: {
              $max: {
                $cond: [{ $or: fields.map((field) => ({ $isArray: '$' + field })) }, 1, 0],
              },
            },
          },
        },
        { $match: { $or: [{ count: { $gt: 1 } }, { malformed: 1 }] } },
        { $limit: 1 },
        { $project: { _id: 0, conflict: { $literal: true } } },
      ],
      { allowDiskUse: true, maxTimeMS: 60000 },
    )
    .toArray();
  return Boolean(result);
}

export async function runAdm03Migration({
  action,
  expectedDatabase,
  confirmApprovedMigration = false,
  envSource = process.env,
  output = process.stdout,
} = {}) {
  if (!['--plan', '--apply'].includes(action)) {
    throw new Error('Expected --plan or --apply');
  }
  if (!expectedDatabase) {
    throw new Error('An explicit target database name is required');
  }

  const config = loadEnv(envSource);
  if (!config.database.uri) {
    throw new Error('MONGODB_URI is required');
  }
  if (action === '--apply' && expectedDatabase === 'ayra_production' && !confirmApprovedMigration) {
    throw new Error(
      'Applying ADM-03 indexes to ayra_production requires --confirm-approved-migration',
    );
  }

  await mongoose.connect(config.database.uri, {
    ...(config.database.dbName ? { dbName: config.database.dbName } : {}),
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 5000,
    ...(action === '--plan' ? { readPreference: 'secondaryPreferred' } : {}),
  });

  try {
    const { db } = mongoose.connection;
    if (db.databaseName !== expectedDatabase) {
      throw new Error(`Database name "${db.databaseName}" does not match "${expectedDatabase}"`);
    }

    if (action === '--apply') {
      const hello = await db.admin().command({ hello: 1 }, { timeoutMS: 2000 });
      if (!hello.setName || !hello.isWritablePrimary) {
        throw new Error('A writable replica-set primary is required');
      }
    }

    const indexCache = new Map();
    const pending = [];
    let blockers = 0;

    for (const { collection, keys, options = {} } of desiredIndexes) {
      if (!indexCache.has(collection.name)) {
        const exists = await db
          .listCollections({ name: collection.name }, { nameOnly: true })
          .hasNext();
        const existing = exists ? await collection.listIndexes().toArray() : [];
        indexCache.set(collection.name, { exists, existing });
      }
      const { exists, existing } = indexCache.get(collection.name);
      const label = collection.name + '.' + (options.name || Object.keys(keys).join(','));

      const exact = existing.some((index) => keyMatches(index, keys) && hasOptions(index, options));
      const sameKeyDifferentOptions = existing.some(
        (index) => keyMatches(index, keys) && !hasOptions(index, options),
      );
      const sameNameDifferentKey = Boolean(
        options.name &&
        existing.some((index) => index.name === options.name && !keyMatches(index, keys)),
      );
      const duplicateBlock =
        exists && options.unique && (await hasDuplicateValues(collection, keys, options));

      if (exact) {
        output.write(`present ${label}\n`);
      } else if (sameKeyDifferentOptions || sameNameDifferentKey || duplicateBlock) {
        output.write(`blocked ${label}\n`);
        blockers += 1;
      } else {
        output.write(`pending ${label}\n`);
        pending.push({ collection, keys, options });
      }
    }

    if (blockers > 0) {
      throw new Error('ADM-03 index conflicts or duplicate values detected');
    }

    if (action === '--plan') {
      output.write(`ADM-03 dry-run plan completed (${pending.length} pending indexes)\n`);
      return { action, pendingCount: pending.length, appliedCount: 0 };
    }

    for (const { collection, keys, options } of pending) {
      await collection.createIndex(keys, options);
    }
    await businessStorage({ promotions: true });
    output.write(`ADM-03 additive indexes applied and verified (${pending.length} created)\n`);
    return { action, pendingCount: pending.length, appliedCount: pending.length };
  } finally {
    await mongoose.disconnect();
  }
}

const isCli = import.meta.url === `file://${process.argv[1]}`;
if (isCli) {
  const [action, databaseName, ...flags] = process.argv.slice(2);
  runAdm03Migration({
    action,
    expectedDatabase: databaseName,
    confirmApprovedMigration: flags.includes('--confirm-approved-migration'),
  }).catch((error) => {
    process.stderr.write(
      error.constructor === Error
        ? `${error.message}\n`
        : `ADM-03 storage migration failed (${error.name})\n`,
    );
    process.exitCode = 1;
  });
}
