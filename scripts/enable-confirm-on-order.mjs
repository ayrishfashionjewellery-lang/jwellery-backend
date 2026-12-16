#!/usr/bin/env node
/**
 * Enable stock-on-confirmation commerce for active priced variants.
 *
 * Does NOT invent Inventory.availableStock. Sets saleEnabled=true and
 * stockPolicy=confirm_on_order so customers can order; ops confirm availability later.
 *
 * Dry-run (default):
 *   MONGODB_URI=... MONGODB_DB_NAME=ayra_production node scripts/enable-confirm-on-order.mjs
 *
 * Apply:
 *   APPLY=1 MONGODB_URI=... MONGODB_DB_NAME=ayra_production \
 *     node scripts/enable-confirm-on-order.mjs --confirm-stock-on-confirmation
 *
 * Never prints the MongoDB URI.
 */
import mongoose from 'mongoose';

const apply = process.env.APPLY === '1';
const confirmed = process.argv.includes('--confirm-stock-on-confirmation');
const dbName = process.env.MONGODB_DB_NAME;

if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is required');
  process.exit(1);
}
if (!dbName) {
  console.error('MONGODB_DB_NAME is required (expected ayra_production for live)');
  process.exit(1);
}
if (apply && !confirmed) {
  console.error('APPLY=1 requires --confirm-stock-on-confirmation');
  process.exit(1);
}

const uri = process.env.MONGODB_URI;
await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 15_000 });
const connected = mongoose.connection.name;
if (connected !== dbName) {
  console.error(`Connected db "${connected}" does not match MONGODB_DB_NAME "${dbName}"`);
  process.exit(1);
}

const variants = mongoose.connection.db.collection('productvariants');
const inventory = mongoose.connection.db.collection('inventories');

const eligible = {
  status: 'active',
  currency: 'INR',
  pricePaise: { $type: 'number', $gte: 0 },
};

const before = {
  eligible: await variants.countDocuments(eligible),
  saleEnabled: await variants.countDocuments({ ...eligible, saleEnabled: true }),
  confirmOnOrder: await variants.countDocuments({
    ...eligible,
    stockPolicy: 'confirm_on_order',
  }),
  stocked: await inventory.countDocuments({ availableStock: { $gt: 0 } }),
};

console.log(
  JSON.stringify(
    {
      database: connected,
      mode: apply ? 'apply' : 'dry-run',
      before,
    },
    null,
    2,
  ),
);

if (!apply) {
  console.log('Dry-run only. Re-run with APPLY=1 --confirm-stock-on-confirmation to mutate.');
  await mongoose.disconnect();
  process.exit(0);
}

const result = await variants.updateMany(eligible, {
  $set: {
    saleEnabled: true,
    stockPolicy: 'confirm_on_order',
    updatedAt: new Date(),
  },
});

const after = {
  eligible: await variants.countDocuments(eligible),
  saleEnabled: await variants.countDocuments({ ...eligible, saleEnabled: true }),
  confirmOnOrder: await variants.countDocuments({
    ...eligible,
    stockPolicy: 'confirm_on_order',
  }),
  stocked: await inventory.countDocuments({ availableStock: { $gt: 0 } }),
  matched: result.matchedCount,
  modified: result.modifiedCount,
};

console.log(JSON.stringify({ database: connected, mode: 'apply', after }, null, 2));
await mongoose.disconnect();
