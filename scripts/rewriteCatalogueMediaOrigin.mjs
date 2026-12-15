#!/usr/bin/env node
/**
 * Dry-run (default) or apply rewrite of catalogue product image hosts.
 *
 * Usage:
 *   node scripts/rewriteCatalogueMediaOrigin.mjs \
 *     --from https://jwellery-frontend-azure.vercel.app \
 *     --to https://jwellery-frontend-topaz.vercel.app
 *
 * Apply (requires explicit flag; mutates ayra_production products.images):
 *   APPLY=1 node scripts/rewriteCatalogueMediaOrigin.mjs --from ... --to ...
 *
 * Never prints the MongoDB URI. Reads MONGODB_URI / MONGODB_DB_NAME from the environment.
 */
import mongoose from 'mongoose';

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  return process.argv[index + 1] || fallback;
}

const fromOrigin = (arg('--from') || '').replace(/\/$/, '');
const toOrigin = (arg('--to') || '').replace(/\/$/, '');
const apply = process.env.APPLY === '1';
const dbName = process.env.MONGODB_DB_NAME || 'ayra_production';

if (!fromOrigin.startsWith('https://') || !toOrigin.startsWith('https://')) {
  console.error('Require --from and --to as https origins without paths');
  process.exit(1);
}
if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is required');
  process.exit(1);
}

const uri = process.env.MONGODB_URI;
await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10_000 });
const products = mongoose.connection.db.collection('products');

const filter = { 'images.url': { $regex: `^${fromOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/` } };
const matched = await products.countDocuments(filter);
const sample = await products
  .find(filter, { projection: { publicId: 1, slug: 1, 'images.url': 1 } })
  .limit(3)
  .toArray();

console.log(
  JSON.stringify(
    {
      mode: apply ? 'APPLY' : 'DRY_RUN',
      database: mongoose.connection.db.databaseName,
      fromOrigin,
      toOrigin,
      matchedProducts: matched,
      sample: sample.map((doc) => ({
        slug: doc.slug,
        urls: (doc.images || []).map((image) => image.url),
      })),
    },
    null,
    2,
  ),
);

if (!apply) {
  console.log('Dry run only. Re-run with APPLY=1 after approval to mutate.');
  await mongoose.disconnect();
  process.exit(0);
}

const result = await products.updateMany(filter, [
  {
    $set: {
      images: {
        $map: {
          input: '$images',
          as: 'image',
          in: {
            $mergeObjects: [
              '$$image',
              {
                url: {
                  $replaceOne: {
                    input: '$$image.url',
                    find: fromOrigin,
                    replacement: toOrigin,
                  },
                },
              },
            ],
          },
        },
      },
    },
  },
]);

console.log(JSON.stringify({ modifiedCount: result.modifiedCount, matchedCount: result.matchedCount }));
await mongoose.disconnect();
