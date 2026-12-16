#!/usr/bin/env node
/**
 * Seeds an isolated pay-later browser journey into a disposable loopback `_test` database:
 * one published, sale-enabled product with real stock, a customer and an administrator with
 * issued sessions. Writes the fixture JSON (including session secrets) to the given path.
 *
 *   MONGODB_TEST_URI=mongodb://127.0.0.1:27017/paylater_e2e_test \
 *     node scripts/seed-pay-later-e2e.mjs /tmp/pay-later-fixture.json
 *
 * Refuses any URI that is not loopback with an explicit `_test` database.
 */
import { writeFileSync } from 'node:fs';

import mongoose from 'mongoose';

import { createDatabase } from '../src/config/database.js';
import { requireTestDatabaseUri } from '../src/config/testDatabase.js';
import { AuthSession } from '../src/models/AuthSession.js';
import { Category } from '../src/models/Category.js';
import { Inventory } from '../src/models/Inventory.js';
import { Product } from '../src/models/Product.js';
import { ProductVariant } from '../src/models/ProductVariant.js';
import { User } from '../src/models/User.js';
import { adminAccountKey } from '../src/services/auth/adminIdentity.js';
import { createAuthService } from '../src/services/auth/authService.js';
import {
  catalogueControlCollection,
  catalogueModels,
} from '../src/services/catalogue/writeStorage.js';
import { checkCommerceStorage, commerceModels } from '../src/services/commerce/storage.js';

const uri = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
const output = process.argv[2];
if (!output) throw new Error('Pass the fixture output path as the first argument');

const logger = { info() {}, warn() {}, error: console.error, debug() {} };
const db = createDatabase({ uri, directConnection: true, logger, serverSelectionTimeoutMS: 4000 });
await db.connect();
try {
  await mongoose.connection.db.dropDatabase();
  for (const Model of [...catalogueModels, ...commerceModels, User, AuthSession])
    await Model.createIndexes();
  await mongoose.connection.db
    .collection(catalogueControlCollection)
    .insertOne({ _id: 'catalogue', revision: 0 });
  if (!(await checkCommerceStorage()))
    throw new Error('Commerce storage is not ready (replica set and declared indexes required)');

  const category = await Category.create({
    name: 'Pay Later Fixtures',
    slug: 'pay-later-fixtures',
    status: 'active',
  });
  const product = await Product.create({
    publicId: 'pay-later-e2e-ring',
    slug: 'pay-later-e2e-ring',
    name: 'Pay Later Fixture Ring',
    description: 'Isolated synthetic data for the pay-later browser journey',
    categoryId: category._id,
    status: 'active',
    publishedAt: new Date(),
  });
  const variant = await ProductVariant.create({
    publicId: 'pay-later-e2e-ring-variant',
    productId: product._id,
    pricePaise: 125000,
    status: 'active',
    saleEnabled: true,
    options: { finish: 'polished' },
  });
  const stock = 3;
  await Inventory.create({ variantId: variant._id, availableStock: stock });

  const auth = createAuthService();
  const customer = await User.create({
    email: 'pay-later-e2e@example.test',
    fullName: 'Pay Later Shopper',
    role: 'customer',
    emailVerifiedAt: new Date(),
    passwordHash: 'test-only-no-login',
  });
  const administrator = await User.create({
    email: adminAccountKey('paylater-e2e-admin'),
    fullName: 'Pay Later Admin',
    role: 'admin',
    emailVerifiedAt: new Date(),
    passwordHash: 'test-only-no-login',
  });
  const fixture = {
    database: mongoose.connection.name,
    line: { productId: product.publicId, variantId: variant.publicId, quantity: 1 },
    pricePaise: variant.pricePaise,
    stock,
    customerSession: (await auth.sessions.issue(customer)).secret,
    adminSession: (await auth.sessions.issue(administrator)).secret,
  };
  writeFileSync(output, JSON.stringify(fixture, null, 2), { mode: 0o600 });
  process.stdout.write(
    `Seeded ${fixture.database} with ${stock} units of ${fixture.line.variantId}\n`,
  );
} finally {
  await db.disconnect();
}
