import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../app.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { AuthSession } from '../../models/AuthSession.js';
import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { User } from '../../models/User.js';
import { adminAccountKey } from '../../services/auth/adminIdentity.js';
import { createAuthService } from '../../services/auth/authService.js';
import { silentLogger, testConfig } from '../helpers.js';

const basePath = '/api/v1/admin';
const summaryPath = '/dashboard/summary';
const legacyPaths = [
  '/products?page=1&pageSize=8',
  '/products?page=1&pageSize=1&status=active',
  '/products?page=1&pageSize=1&status=draft',
  '/products?page=1&pageSize=1&status=archived',
  '/categories?page=1&pageSize=48',
  '/collections?page=1&pageSize=48',
  '/inventory?page=1&pageSize=48',
];

describe('Administrator dashboard with isolated MongoDB', () => {
  let app;
  let productionApp;
  let emptyDashboard;
  let adminCookie;
  let customerCookie;

  function adminGet(path) {
    return request(app)
      .get(basePath + path)
      .set('Cookie', adminCookie);
  }

  beforeAll(async () => {
    const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = requireTestDatabaseUri(
      base.replace(/[^/]+$/, 'dash_' + randomUUID().replaceAll('-', '') + '_test'),
    );
    await mongoose.connect(uri, {
      directConnection: true,
      autoIndex: false,
      autoCreate: false,
      monitorCommands: true,
    });
    for (const model of [
      Category,
      Collection,
      Inventory,
      Product,
      ProductVariant,
      User,
      AuthSession,
    ]) {
      await model.createIndexes();
    }

    const authService = createAuthService();
    app = createApp({ config: testConfig(), logger: silentLogger, authService });
    productionApp = createApp({
      config: testConfig({
        NODE_ENV: 'production',
        MONGODB_URI: uri,
        CLIENT_ORIGIN: 'https://shop.example.test',
        ADMIN_ORIGIN: 'https://admin.example.test',
      }),
      logger: silentLogger,
      authService,
    });
    for (const role of ['admin', 'customer']) {
      const user = await User.create({
        email: role === 'admin' ? adminAccountKey(role) : role + '@isolated.example.test',
        fullName: role,
        role,
        passwordHash: 'fixture-only-password',
        emailVerifiedAt: new Date(),
      });
      const session = await authService.sessions.issue(user);
      if (role === 'admin') {
        adminCookie = 'ayra_admin_session=' + session.secret;
        emptyDashboard = await adminGet(summaryPath);
      } else {
        customerCookie = 'ayra_session=' + session.secret;
      }
    }

    const categoryIds = [];
    for (let i = 0; i < 4; i += 1) {
      const category = await Category.create({ name: 'Category ' + i, slug: 'category-' + i });
      categoryIds.push(category._id);
    }
    await Category.create({
      name: 'Child category',
      slug: 'child-category',
      parentId: categoryIds[0],
    });
    await Collection.create({ name: 'Collection', slug: 'fixture-collection' });
    const image = {
      url: 'https://media.example.test/photo.webp',
      alt: 'Test product',
      role: 'primary',
    };
    await Product.insertMany(
      Array.from({ length: 24 }, (_, index) => ({
        publicId: 'product-' + index,
        slug: 'product-' + index,
        name: 'Product ' + index,
        description: 'Synthetic dashboard fixture',
        demonstration: index === 16,
        categoryId: categoryIds[index % 4],
        status: index < 16 ? 'active' : index < 23 ? 'draft' : 'archived',
        images: index === 0 ? [] : [image],
      })),
    );
    const active = await Product.findOne({ publicId: 'product-0' });
    const draft = await Product.findOne({ publicId: 'product-16' });
    for (const [index, stock, status, productId] of [
      [0, 0, 'active', active._id],
      [1, 3, 'active', active._id],
      [2, 4, 'active', active._id],
      [3, undefined, 'active', active._id],
      [4, 0, 'archived', active._id],
      [5, 0, 'active', draft._id],
    ]) {
      const variant = await ProductVariant.create({
        publicId: 'variant-' + index,
        sku: 'SKU-' + index,
        options: { size: String(index) },
        productId,
        pricePaise: 1000,
        saleEnabled: false,
        status,
      });
      if (stock !== undefined)
        await Inventory.create({ variantId: variant._id, availableStock: stock });
    }
  });

  afterAll(async () => {
    if (mongoose.connection.name?.startsWith('dash_')) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('returns genuine zero for initialized storage with no business records', () => {
    expect(emptyDashboard.status).toBe(200);
    expect(emptyDashboard.body.data.summary).toEqual({
      products: { total: 0, active: 0, draft: 0, archived: 0 },
      taxonomy: { categories: 0, collections: 0 },
      customers: { total: 0 },
      inventory: {
        lowStockVariants: 0,
        outOfStockVariants: 0,
        uninitializedVariants: 0,
        lowStockThreshold: 3,
      },
      orders: { available: false, scope: 'sandbox', total: null, pending: null, recent: null },
      attention: [],
      sales: { available: false, reason: 'COMMERCIAL_PURCHASING_DISABLED' },
    });
  });

  it('requires the same administrator session and trusted-origin policy as the catalogue', async () => {
    await request(app)
      .get(basePath + summaryPath)
      .expect(401);
    await request(app)
      .get(basePath + summaryPath)
      .set('Cookie', customerCookie)
      .expect(401);
    await request(app)
      .get(basePath + summaryPath)
      .set('X-Ayra-Session', 'admin')
      .set('Cookie', customerCookie.replace('ayra_session=', 'ayra_admin_session='))
      .expect(401);
    await adminGet(summaryPath).set('Origin', 'http://localhost:5173').expect(403);
    await adminGet(summaryPath + '?page=1').expect(400);
  });

  it('matches legacy root-category and complete product totals and shows missing order storage as unavailable', async () => {
    const products = await adminGet(legacyPaths[0]).expect(200);
    const categories = await adminGet(legacyPaths[4]).expect(200);
    expect(products.body).toMatchObject({ success: true, meta: { totalItems: 24, pageSize: 8 } });
    expect(products.body.data.items).toHaveLength(8);
    expect(categories.body.meta.totalItems).toBe(4);
    const response = await adminGet(summaryPath).expect(200).expect('Cache-Control', 'no-store');
    const { summary } = response.body.data;
    expect(summary).toMatchObject({
      products: { total: 24, active: 16, draft: 7, archived: 1 },
      taxonomy: { categories: 4, collections: 1 },
      customers: { total: 1 },
      inventory: {
        lowStockVariants: 1,
        outOfStockVariants: 1,
        uninitializedVariants: 1,
        lowStockThreshold: 3,
      },
      orders: { available: false, scope: 'sandbox', total: null, pending: null, recent: null },
      sales: { available: false, reason: 'COMMERCIAL_PURCHASING_DISABLED' },
    });
    expect(summary.attention).toHaveLength(5);
    expect(
      summary.attention.every((row) => ['DRAFT', 'MISSING_PRIMARY_IMAGE'].includes(row.reason)),
    ).toBe(true);
  });

  it('returns real zero for initialized order storage and only bounded, redacted sandbox order summaries', async () => {
    await CommerceOrder.createIndexes();
    const empty = await adminGet(summaryPath).expect(200);
    expect(empty.body.data.summary.orders).toEqual({
      available: true,
      scope: 'sandbox',
      total: 0,
      pending: 0,
      recent: [],
    });
    await CommerceOrder.collection.insertMany(
      Array.from({ length: 8 }, (_, index) => ({
        publicId: 'order-' + index,
        quoteId: 'quote-' + index,
        ownerKey: 'fixture',
        requestKey: 'request-' + index,
        sandbox: index < 7,
        placedAt: new Date(Date.UTC(2026, 0, index + 1)),
        orderState: index % 2 ? 'awaiting_payment' : 'confirmed',
        paymentState: 'pending',
        fulfilmentState: 'unfulfilled',
        contact: { email: 'fixture@example.test' },
        totals: { totalPaise: 9900 },
      })),
    );
    const response = await adminGet(summaryPath).expect(200);
    const { orders } = response.body.data.summary;
    expect(orders).toMatchObject({ available: true, scope: 'sandbox', total: 7, pending: 3 });
    expect(orders.recent.map((row) => row.id)).toEqual([
      'order-6',
      'order-5',
      'order-4',
      'order-3',
      'order-2',
    ]);
    expect(orders.recent[0]).not.toHaveProperty('contact');
    expect(orders.recent[0]).not.toHaveProperty('ownerKey');
    const production = await request(productionApp)
      .get(basePath + summaryPath)
      .set('Cookie', '__Host-' + adminCookie)
      .expect(200);
    const summary = production.body.data.summary;
    expect(summary.orders).toEqual(orders);
    expect(summary.sales).toEqual({ available: false, reason: 'COMMERCIAL_PURCHASING_DISABLED' });
    expect(summary.products).toEqual({ total: 24, active: 16, draft: 7, archived: 1 });
    expect(summary.orders.recent).toHaveLength(5);
    expect(summary.attention).toHaveLength(5);
    expect(summary.orders.recent[0]).toEqual({
      id: 'order-6',
      placedAt: '2026-01-07T00:00:00.000Z',
      orderState: 'confirmed',
      paymentState: 'pending',
      fulfilmentState: 'unfulfilled',
    });
    expect(Buffer.byteLength(production.text)).toBeLessThan(4096);
  });

  it('reduces dashboard round trips and database commands on the same fixtures', async () => {
    const client = mongoose.connection.getClient();
    async function measure(paths) {
      let commands = 0;
      const observe = ({ commandName }) => {
        if (['aggregate', 'find', 'listCollections'].includes(commandName)) commands += 1;
      };
      client.on('commandStarted', observe);
      const start = performance.now();
      try {
        await Promise.all(paths.map((path) => adminGet(path).expect(200)));
        return {
          requests: paths.length,
          commands,
          milliseconds: Math.round(performance.now() - start),
        };
      } finally {
        client.off('commandStarted', observe);
      }
    }
    const legacy = await measure(legacyPaths);
    const consolidated = await measure([summaryPath]);
    expect(legacy.commands).toBe(21);
    expect(consolidated.commands).toBe(10);
    process.stdout.write(
      JSON.stringify({ dashboardFixtureComparison: { legacy, consolidated } }) + '\n',
    );
  });

  it('returns a service error instead of false zero counts when required storage is missing', async () => {
    await Category.collection.drop();
    const response = await adminGet(summaryPath).expect(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(response.body).not.toHaveProperty('data');
  });
});
