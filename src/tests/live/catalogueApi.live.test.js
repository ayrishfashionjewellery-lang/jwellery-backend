import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../app.js';
import { createDatabase } from '../../config/database.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { User } from '../../models/User.js';
import { adminAccountKey } from '../../services/auth/adminIdentity.js';
import { createAuthService } from '../../services/auth/authService.js';
import { validateCartLines } from '../../services/catalogue/cartValidation.js';
import { DEMONSTRATION_QUANTITY } from '../../services/catalogue/demonstrationAvailability.js';
import { createOrders } from '../../services/commerce/orders.js';
import { cataloguePipeline } from '../../services/catalogue/discovery.js';
import {
  catalogueModels,
  catalogueControlCollection,
  checkCatalogueWriteStorage,
} from '../../services/catalogue/writeStorage.js';
import { AuthSession } from '../../models/AuthSession.js';
import { silentLogger, testConfig } from '../helpers.js';

const media = 'https://media.example.test';
const photo = { url: media + '/test.webp', alt: 'Synthetic fixture', role: 'primary' };
const adminOrigin = 'http://localhost:5174';
const api = '/api/v1';
const productId = 'synthetic-band';
const firstVariant = 'public-variant-a';
const category = { slug: 'bands', name: 'Bagues' };

describe('Phase 16 catalogue API against disposable MongoDB', () => {
  let database;
  let authService;
  let app;
  let adminCookie;
  let customerCookie;
  let root;
  let otherRoot;
  let measuredExisting;

  const get = (path) => request(app).get(api + path);
  const adminGet = (path) => get('/admin' + path).set('Cookie', adminCookie);
  const mutate = (method, path, body, key) => {
    const client = request(app);
    const call = client[method](api + '/admin' + path)
      .set('Cookie', adminCookie)
      .set('Origin', adminOrigin)
      .send(body);
    return key ? call.set('Idempotency-Key', key) : call;
  };

  async function seedProduct(input, variants) {
    const product = await Product.create({
      name: 'Fixture',
      description: 'Synthetic catalogue fixture',
      images: [photo],
      categoryId: root._id,
      status: 'active',
      ...input,
    });
    for (const { stock, ...settings } of variants) {
      const configured = await ProductVariant.create({
        pricePaise: 500,
        status: 'active',
        saleEnabled: true,
        ...settings,
        productId: product._id,
      });
      if (stock !== undefined)
        await Inventory.create({ variantId: configured._id, availableStock: stock });
    }
    return product;
  }

  beforeAll(async () => {
    const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = base.replace(/[^/]+$/, 'cat_' + randomUUID().replaceAll('-', '') + '_test');
    database = createDatabase({
      uri: requireTestDatabaseUri(uri),
      directConnection: true,
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 4000,
      logger: silentLogger,
    });
    await database.connect();
    measuredExisting = await checkCatalogueWriteStorage().catch(() => false);
    for (const Model of [...catalogueModels, User, AuthSession]) await Model.createIndexes();
    await mongoose.connection.db
      .collection(catalogueControlCollection)
      .insertOne({ _id: 'catalogue', revision: 0 });
    const writesReady = await checkCatalogueWriteStorage();
    if (!writesReady) throw new Error('Phase 16 live tests require a disposable replica set');
    authService = createAuthService();
    app = createApp({
      config: testConfig({ CATALOGUE_MEDIA_ORIGINS: media }),
      logger: silentLogger,
      authService,
      catalogueWrites: writesReady,
    });
    for (const role of ['admin', 'customer']) {
      const user = await User.create({
        email: role === 'admin' ? adminAccountKey(role) : role + '@isolated.example.test',
        fullName: role,
        role,
        passwordHash: 'test-only-no-login',
        emailVerifiedAt: new Date(),
      });
      const session = await authService.sessions.issue(user);
      const cookie = (role === 'admin' ? 'ayra_admin_session=' : 'ayra_session=') + session.secret;
      if (role === 'admin') adminCookie = cookie;
      else customerCookie = cookie;
    }
    root = await Category.create({ ...category, status: 'active' });
    otherRoot = await Category.create({ slug: 'chains', name: 'Chains', status: 'active' });
    const child = await Category.create({
      slug: 'stack',
      name: 'Stack',
      parentId: root._id,
      status: 'active',
    });
    const collection = await Collection.create({ slug: 'edit', name: 'Edit', status: 'active' });

    await seedProduct(
      {
        publicId: productId,
        slug: productId,
        name: 'Lumière Band',
        subcategoryId: child._id,
        collectionIds: [collection._id],
        featured: true,
        newArrival: true,
        bestsellerRank: 2,
        tags: ['hand detail'],
        baseMaterial: 'brass',
        decorativeStones: [{ label: 'glass' }],
        specificationsVerified: true,
      },
      [
        { publicId: firstVariant, options: { finish: 'matte' }, pricePaise: 100, stock: 4 },
        {
          publicId: 'public-variant-b',
          options: { finish: 'matte', size: '2' },
          pricePaise: 100,
          stock: 2,
        },
        { publicId: 'public-variant-c', options: { finish: 'polished' }, pricePaise: 200 },
      ],
    );
    await seedProduct(
      {
        publicId: 'synthetic-backup',
        slug: 'synthetic-backup',
        name: 'Second Band',
        collectionIds: [collection._id],
        baseMaterial: 'unverified label',
      },
      [{ publicId: 'different-variant', options: { finish: 'matte' }, pricePaise: 100 }],
    );
    for (const [state, demonstration] of [
      ['draft', false],
      ['archived', false],
      ['active', true],
    ]) {
      const id = demonstration ? 'hidden-demo' : 'hidden-' + state;
      await seedProduct({ publicId: id, slug: id, status: state, demonstration }, [
        { publicId: id + '-variant' },
      ]);
    }
  });

  afterAll(async () => {
    await database?.disconnect();
  });

  it('uses explicit indexes and a fresh namespace', () => {
    expect(measuredExisting).toBe(false);
    expect(mongoose.connection.name).toMatch(/^cat_[a-f0-9]{32}_test$/);
  });

  it('returns visible products with exact totals, stable ties and paging boundaries', async () => {
    const all = await get('/products?categoryScope=bands&pageSize=1&sort=price-asc').expect(200);
    expect(all.body.meta).toEqual({
      page: 1,
      pageSize: 1,
      totalItems: 2,
      totalPages: 2,
      hasNextPage: true,
    });
    expect(all.body.data.items.map(({ id }) => id)).toEqual(['synthetic-backup']);
    const next = await get('/products?categoryScope=bands&pageSize=1&sort=price-asc&page=2').expect(
      200,
    );
    expect(next.body.data.items.map(({ id }) => id)).toEqual([productId]);
    const beyond = await get('/products?categoryScope=bands&pageSize=1&page=3').expect(200);
    expect(beyond.body.data.items).toEqual([]);
    expect(beyond.body.meta.totalItems).toBe(2);
    for (const slug of ['hidden-draft', 'hidden-archived', 'hidden-demo'])
      await get('/products/' + slug).expect(404);
  });

  it('returns public detail, real associations, verified attributes and safe availability', async () => {
    const response = await get('/products/' + productId).expect(200);
    const item = response.body.data.product;
    expect(item).toMatchObject({
      id: productId,
      baseMaterial: 'brass',
      currency: 'INR',
      priceFromPaise: 100,
      priceToPaise: 200,
      availability: 'in-stock',
      image: photo,
      category,
    });
    expect(item.variants[0]).toMatchObject({
      id: firstVariant,
      productId,
      availability: 'in-stock',
    });
    expect(item.variants[2].availability).toBe('out-of-stock');
    expect(response.text).not.toMatch(
      /"_id"|availableStock|reservedStock|lastAdjustment|discovery|optionKey/,
    );
    const another = await get('/products/synthetic-backup').expect(200);
    expect(another.body.data.product.baseMaterial).toBeNull();
  });

  it('lists root categories, scoped subcategories and collections', async () => {
    const roots = await get('/categories').expect(200);
    expect(roots.body.data.items.map(({ slug }) => slug)).toEqual(['bands', 'chains']);
    const children = await get('/categories/bands/subcategories').expect(200);
    expect(children.body.data.items.map(({ slug }) => slug)).toEqual(['stack']);
    await get('/categories/stack').expect(404);
    await get('/collections/edit').expect(200);
    const scoped = await get(
      '/products?collectionScope=edit&categoryScope=bands&subcategoryScope=stack',
    ).expect(200);
    expect(scoped.body.meta.totalItems).toBe(1);
  });

  it('matches accents, weighted tokens and literal search with consistent exact counts', async () => {
    const first = await get('/search?q=LUMIERE%20bagues').expect(200);
    expect(first.body.data.items.map(({ id }) => id)).toEqual([productId]);
    expect(first.body.meta.totalItems).toBe(1);
    const literal = await get('/search?q=%24%2E%2A').expect(200);
    expect(literal.body.meta.totalItems).toBe(0);
    const tags = await get('/search?q=hand%20detail').expect(200);
    expect(tags.body.meta.totalItems).toBe(1);
  });

  it('uses OR within groups, AND across groups and counts each sibling facet once', async () => {
    const hits = await get(
      '/products?collectionScope=edit&finish=matte&finish=polished&material=brass&availability=in-stock',
    ).expect(200);
    expect(hits.body.meta.totalItems).toBe(1);
    expect(hits.body.data.items[0].priceToPaise).toBe(100);
    expect(hits.body.data.facets.finish).toEqual([{ value: 'matte', label: 'matte', count: 1 }]);
    expect(hits.body.data.facets.availability).toEqual([
      { value: 'in-stock', label: 'in-stock', count: 1 },
      { value: 'out-of-stock', label: 'out-of-stock', count: 1 },
    ]);
    const gap = await get('/products?finish=polished&maxPricePaise=100').expect(200);
    expect(gap.body.meta.totalItems).toBe(0);
    expect(gap.body.data.facets.finish).toContainEqual({
      value: 'matte',
      label: 'matte',
      count: 2,
    });
  });

  it('serves new arrivals and labels editorial bestseller ranking', async () => {
    const arrivals = await get('/products?view=new-arrivals').expect(200);
    expect(arrivals.body.data.items.map(({ id }) => id)).toEqual([productId]);
    const ranked = await get('/products?view=bestsellers').expect(200);
    expect(ranked.body.meta.rankingSource).toBe('editorial');
    expect(ranked.body.data.items.map(({ id }) => id)).toEqual([productId]);
  });

  it('enforces administrator sessions, exact mutation origin and mass assignment checks', async () => {
    await get('/admin/products').expect(401);
    await get('/admin/products').set('Cookie', customerCookie).expect(401);
    await adminGet('/products').set('Origin', 'http://localhost:5173').expect(403);
    await request(app)
      .post(api + '/admin/products')
      .set('Cookie', adminCookie)
      .send({})
      .expect(403);
    await mutate('post', '/products', { name: 'Injected', status: 'active' }).expect(400);
    await mutate('post', '/products', { name: 'Injected', category: { $ne: null } }).expect(400);
  });

  it('supports taxonomy draft creation, activation and referential archive guards', async () => {
    await mutate('post', '/categories', {
      slug: 'new-root',
      name: 'New root',
      sortOrder: 3,
    }).expect(201);
    await mutate('post', '/categories/new-root/subcategories', {
      slug: 'child',
      name: 'Child',
    }).expect(201);
    await mutate('patch', '/categories/new-root/subcategories/child', { status: 'active' }).expect(
      409,
    );
    await mutate('patch', '/categories/new-root', { status: 'active' }).expect(200);
    await mutate('patch', '/categories/new-root/subcategories/child', { status: 'active' }).expect(
      200,
    );
    await mutate('patch', '/categories/new-root', { status: 'archived' }).expect(409);
    await mutate('patch', '/categories/bands', { status: 'archived' }).expect(409);
    await mutate('patch', '/collections/edit', { status: 'archived' }).expect(409);
  });

  it('validates admin product edits, slug uniqueness, taxonomy and publication', async () => {
    const input = {
      id: 'editorial-test',
      slug: 'editorial-test',
      name: 'Draft',
      category: 'bands',
      description: 'Test',
    };
    await mutate('post', '/products', { ...input, subcategory: 'unrelated' }).expect(400);
    await mutate('post', '/products', {
      ...input,
      images: [{ ...photo, url: 'https://private.example.test/secret' }],
    }).expect(400);
    await mutate('post', '/products', input).expect(201);
    await mutate('post', '/products', { ...input, id: 'other-product-id' }).expect(409);
    await mutate('patch', '/products/editorial-test', { status: 'active' }).expect(409);
    await mutate('patch', '/products/editorial-test', { images: [photo], name: 'Edited' }).expect(
      200,
    );
    await mutate('patch', '/products/editorial-test', { status: 'active' }).expect(409);
    await mutate('post', '/products/editorial-test/variants', {
      id: 'configured-option',
      pricePaise: 123,
    }).expect(201);
    await mutate('patch', '/products/editorial-test/variants/configured-option', {
      status: 'active',
    }).expect(200);
    await mutate('patch', '/products/editorial-test', { status: 'active' }).expect(200);
    await get('/products/editorial-test').expect(200);
    await mutate('patch', '/products/editorial-test', { slug: 'renamed' }).expect(409);
    await mutate('patch', '/products/editorial-test/variants/configured-option', {
      status: 'archived',
    }).expect(409);
    await mutate('patch', '/products/editorial-test', { status: 'archived' }).expect(200);
    await get('/products/editorial-test').expect(404);
  });

  it('enforces variant ownership, normalized SKU and option uniqueness, and integer prices', async () => {
    await adminGet('/products/synthetic-backup/variants/' + firstVariant).expect(404);
    await mutate('post', '/products/' + productId + '/variants', { pricePaise: 1.1 }).expect(400);
    await mutate('post', '/products/' + productId + '/variants', {
      pricePaise: 100,
      currency: 'USD',
    }).expect(400);
    await mutate('post', '/products/' + productId + '/variants', {
      pricePaise: 100,
      options: { finish: 'MATTE' },
    }).expect(409);
    await mutate('patch', '/products/' + productId + '/variants/' + firstVariant, {
      sku: 'unique-sku',
    }).expect(200);
    await mutate('post', '/products/synthetic-backup/variants', {
      pricePaise: 100,
      sku: ' UNIQUE-SKU ',
      options: { finish: 'etched' },
    }).expect(409);
  });

  it('includes variant sale eligibility and lifecycle in inventory list and detail reads', async () => {
    await seedProduct({ publicId: 'inventory-status-fixture', slug: 'inventory-status-fixture' }, [
      {
        publicId: 'archived-inventory-fixture',
        status: 'archived',
        saleEnabled: false,
      },
    ]);
    const active = await adminGet('/inventory/' + firstVariant).expect(200);
    expect(active.body.data.inventory).toMatchObject({
      saleEnabled: true,
      variantStatus: 'active',
    });

    const archived = await adminGet('/inventory?page=1&pageSize=48&status=archived').expect(200);
    const row = archived.body.data.items.find(
      (item) => item.variantId === 'archived-inventory-fixture',
    );
    expect(row).toMatchObject({
      productId: 'inventory-status-fixture',
      saleEnabled: false,
      variantStatus: 'archived',
      initialized: false,
    });
    const archivedDetail = await adminGet('/inventory/archived-inventory-fixture').expect(200);
    expect(archivedDetail.body.data.inventory).toEqual(row);
  });

  it('applies concurrent stock adjustments atomically and safely replays adjustment keys', async () => {
    const path = '/inventory/' + firstVariant + '/adjustments';
    await mutate(
      'post',
      path,
      { delta: -50, reason: 'Synthetic count' },
      'stock-negative-001',
    ).expect(409);
    const same = () =>
      mutate('post', path, { delta: 1, reason: 'Synthetic count' }, 'stock-shared-001');
    const results = await Promise.all([
      same(),
      same(),
      ...[0, 1, 2, 3].map((n) =>
        mutate('post', path, { delta: 1, reason: 'Synthetic count' }, 'stock-increase-00' + n),
      ),
    ]);
    expect(results.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(results[0].body.data.inventory).toEqual(results[1].body.data.inventory);
    const stock = await adminGet('/inventory/' + firstVariant).expect(200);
    expect(stock.body.data.inventory).toMatchObject({
      availableStock: 9,
      reservedStock: 0,
      totalStock: 9,
      lastAdjustment: { reason: 'Synthetic count', actorId: expect.any(String) },
    });
    await mutate(
      'post',
      path,
      { delta: 2, reason: 'Different request' },
      'stock-shared-001',
    ).expect(409);
    await mutate(
      'post',
      path,
      { delta: Number.MAX_SAFE_INTEGER, reason: 'Overflow' },
      'stock-overflow-001',
    ).expect(409);
    await mutate('post', path, { delta: -1, reason: 'No key' }).expect(400);
  });

  it('initializes balances concurrently and leaves reserved stock outside adjustments', async () => {
    const variantId = 'different-variant';
    const path = '/inventory/' + variantId + '/adjustments';
    const requests = ['first', 'second'].map((suffix) =>
      mutate('post', path, { delta: 1, reason: 'Initialize fixture' }, 'initialize-' + suffix),
    );
    expect((await Promise.all(requests)).map(({ status }) => status)).toEqual([200, 200]);
    const item = await ProductVariant.findOne({ publicId: variantId }).select('_id');
    await Inventory.updateOne({ variantId: item._id }, { reservedStock: 2 });
    const result = await mutate(
      'post',
      path,
      { delta: -2, reason: 'Fixture reduction' },
      'remove-initial-001',
    ).expect(200);
    expect(result.body.data.inventory).toMatchObject({
      availableStock: 0,
      reservedStock: 2,
      totalStock: 2,
    });
    await mutate(
      'post',
      path,
      { delta: -1, reason: 'Reserved cannot be removed' },
      'remove-reserved-001',
    ).expect(409);
  });

  it('validates a cart by persisted relationships, aggregate units and current price without writes', async () => {
    const before = await Inventory.findOne({
      variantId: (await ProductVariant.findOne({ publicId: 'public-variant-b' }))._id,
    }).lean();
    const result = await validateCartLines([
      { productId, variantId: 'public-variant-b', quantity: 2 },
      { productId, variantId: 'public-variant-b', quantity: 1 },
      { productId: 'synthetic-backup', variantId: firstVariant, quantity: 1 },
      { productId, variantId: 'public-variant-c', quantity: 1 },
      { productId, variantId: firstVariant, quantity: 1 },
    ]);
    expect(result.valid).toBe(false);
    expect(result.merchandiseSubtotalPaise).toBe(100);
    expect(result.lines.map(({ status }) => status)).toEqual([
      'quantity-unavailable',
      'quantity-unavailable',
      'removed',
      'unavailable',
      'available',
    ]);
    expect(await Inventory.findById(before._id).lean()).toEqual(before);
  });

  it('adds simulated demonstration quantity without writing inventory or enabling sale', async () => {
    const id = 'demo-availability-band';
    const variantId = 'demo-availability-variant';
    await seedProduct({ publicId: id, slug: id, name: 'Demonstration band' }, [
      {
        publicId: variantId,
        options: { finish: 'gold', size: '6' },
        pricePaise: 250000,
        saleEnabled: false,
      },
    ]);
    const inventoryCount = await Inventory.countDocuments();
    const stored = await ProductVariant.findOne({ publicId: variantId }).lean();
    const line = { productId: id, variantId, quantity: 1 };
    expect((await validateCartLines([line])).lines[0].status).toBe('unavailable');

    const open = await validateCartLines([{ ...line, quantity: 2 }], {
      demonstrationAvailability: true,
      includeSnapshots: true,
    });
    expect(open).toMatchObject({
      valid: true,
      demonstration: true,
      merchandiseSubtotalPaise: 500000,
      snapshots: [],
    });
    expect(open.lines[0]).toMatchObject({
      status: 'available',
      availableQuantity: DEMONSTRATION_QUANTITY,
      unitPricePaise: 250000,
      demonstration: true,
    });
    expect(
      (
        await validateCartLines([{ ...line, quantity: DEMONSTRATION_QUANTITY + 1 }], {
          demonstrationAvailability: true,
        })
      ).lines[0].status,
    ).toBe('quantity-unavailable');

    const quote = await createOrders({ demonstrationAvailability: true }).quote({ lines: [line] });
    expect(quote).toMatchObject({
      status: 'incomplete',
      quoteId: null,
      blockers: ['COMMERCIAL_PURCHASING_DISABLED', 'PAYMENT_PROVIDER_UNAVAILABLE'],
    });
    expect(await Inventory.countDocuments()).toBe(inventoryCount);
    expect(await ProductVariant.findOne({ publicId: variantId }).lean()).toMatchObject({
      saleEnabled: false,
      pricePaise: stored.pricePaise,
    });
  });

  it.each([{ pricePaise: -1 }, { pricePaise: 1.5 }, { pricePaise: '100' }, { currency: 'USD' }])(
    'excludes corrupt persisted merchandise from checkout authority (%j)',
    async (corrupt) => {
      const original = await ProductVariant.collection.findOne({ publicId: firstVariant });
      await ProductVariant.collection.updateOne({ _id: original._id }, { $set: corrupt });
      try {
        const quoteInput = [{ productId, variantId: firstVariant, quantity: 1 }];
        const result = await validateCartLines(quoteInput, { includeSnapshots: true });
        expect(result).toEqual({
          lines: [
            { ...quoteInput[0], status: 'unavailable', availableQuantity: 0, unitPricePaise: null },
          ],
          currency: 'INR',
          merchandiseSubtotalPaise: 0,
          snapshots: [],
          valid: false,
        });
      } finally {
        await ProductVariant.collection.updateOne(
          { _id: original._id },
          {
            $set: { pricePaise: original.pricePaise, currency: original.currency },
          },
        );
      }
    },
  );

  it('measures indexed and aggregate reads on a 24-product synthetic catalogue', async () => {
    for (let i = 0; i < 19; i++) {
      const id = 'bench-' + String(i).padStart(2, '0');
      await seedProduct(
        { publicId: id, slug: id, name: 'Measure ' + id, categoryId: otherRoot._id },
        [
          {
            publicId: id + '-variant',
            options: { finish: 'matte' },
            pricePaise: 500,
            stock: i % 2,
          },
        ],
      );
    }
    const productCount = await Product.countDocuments();
    const variantCount = await ProductVariant.countDocuments();
    expect(productCount).toBeGreaterThanOrEqual(24);
    const benchmarks = {};
    for (const [name, query] of Object.entries({
      listing: { page: 1, pageSize: 12 },
      filtered: { page: 1, pageSize: 12, categoryScope: 'chains', finish: ['matte'] },
      search: { page: 1, pageSize: 12, q: 'lumiere' },
    })) {
      const { stages } = cataloguePipeline(query);
      const samples = [];
      for (let i = 0; i < 5; i++) {
        const start = performance.now();
        await Product.aggregate(stages);
        samples.push(performance.now() - start);
      }
      benchmarks[name] = Number(samples.sort((a, b) => a - b)[2].toFixed(2));
    }
    const { stages } = cataloguePipeline({ page: 1, pageSize: 12, categoryScope: 'chains' });
    const listingPlan = await Product.aggregate(stages).explain('executionStats');
    benchmarks.joinIndexes = listingPlan.stages.flatMap((stage) => stage.indexesUsed ?? []);
    const slug = await Product.findOne({ slug: productId }).explain('executionStats');
    benchmarks.slugKeysExamined = slug.executionStats.totalKeysExamined;
    benchmarks.slugDocsExamined = slug.executionStats.totalDocsExamined;
    process.stdout.write(
      'CATALOGUE_BENCHMARK ' + JSON.stringify({ productCount, variantCount, ...benchmarks }) + '\n',
    );
    expect(benchmarks.slugKeysExamined).toBe(1);
  });
  it('creates, preserves and clears editorial ranks with consistent admin and stored values', async () => {
    const base = { name: 'Fixture', description: 'Synthetic product', category: 'bands' };
    const rawRank = (publicId) =>
      Product.collection.findOne({ publicId }, { projection: { bestsellerRank: 1 } });

    for (const [id, fields] of [
      ['rank-omitted', {}],
      ['rank-explicit-null', { bestsellerRank: null }],
      ['rank-assigned', { bestsellerRank: 2 }],
    ]) {
      const created = await mutate('post', '/products', {
        ...base,
        id,
        slug: id,
        ...fields,
      }).expect(201);
      expect(created.body.data.product.bestsellerRank).toBe(fields.bestsellerRank ?? null);
      const stored = await rawRank(id);
      expect(stored).not.toBeNull();
      if (fields.bestsellerRank) expect(stored.bestsellerRank).toBe(2);
      else expect(stored).not.toHaveProperty('bestsellerRank');
    }

    const path = '/products/rank-assigned';
    const omitted = await mutate('patch', path, { name: 'Edited fixture' }).expect(200);
    expect(omitted.body.data.product.bestsellerRank).toBe(2);
    const cleared = await mutate('patch', path, { bestsellerRank: null }).expect(200);
    expect(cleared.body.data.product.bestsellerRank).toBeNull();
    expect(await rawRank('rank-assigned')).not.toHaveProperty('bestsellerRank');
    expect((await adminGet(path).expect(200)).body.data.product.bestsellerRank).toBeNull();
  });

  it('returns structured 400 errors without persisting negative, fractional or zero editorial ranks', async () => {
    const base = {
      id: 'invalid-rank-creation',
      slug: 'invalid-rank-creation',
      name: 'Fixture',
      description: 'Synthetic product',
      category: 'bands',
    };
    const document = await Product.create({
      publicId: 'invalid-rank-update',
      slug: 'invalid-rank-update',
      name: 'Fixture',
      description: 'Synthetic product',
      categoryId: root._id,
      bestsellerRank: 4,
    });
    for (const bestsellerRank of [-1, 1.5, 0]) {
      const create = await mutate('post', '/products', { ...base, bestsellerRank }).expect(400);
      const update = await mutate('patch', '/products/invalid-rank-update', {
        bestsellerRank,
      }).expect(400);
      for (const { body } of [create, update]) {
        expect(body).toMatchObject({
          success: false,
          requestId: expect.any(String),
          error: {
            code: 'VALIDATION_ERROR',
            details: [expect.objectContaining({ path: 'body.bestsellerRank' })],
          },
        });
      }
    }
    expect(await Product.exists({ publicId: base.id })).toBeNull();
    expect((await Product.findById(document._id).lean()).bestsellerRank).toBe(4);
  });

  it('sorts ranked products first and consistently handles omitted, legacy null and cleared ranks', async () => {
    const scope = await Category.create({
      slug: 'rank-scope',
      name: 'Rank scope',
      status: 'active',
    });
    for (const [id, rank] of [
      ['sort-b-unranked', undefined],
      ['sort-a-legacy', undefined],
      ['sort-d-rank-one', 1],
      ['sort-c-rank-one', 1],
      ['sort-e-rank-two', 2],
    ]) {
      await seedProduct({ publicId: id, slug: id, categoryId: scope._id, bestsellerRank: rank }, [
        { publicId: id + '-variant' },
      ]);
    }
    await Product.collection.updateOne(
      { publicId: 'sort-a-legacy' },
      { $set: { bestsellerRank: null } },
    );
    const ranking = async (query) =>
      (await get('/products?categoryScope=rank-scope&' + query).expect(200)).body;
    const ids = (response) => response.data.items.map(({ id }) => id);

    const all = await ranking('sort=bestselling');
    expect(all.meta).toMatchObject({ totalItems: 5, rankingSource: 'editorial' });
    expect(ids(all)).toEqual([
      'sort-c-rank-one',
      'sort-d-rank-one',
      'sort-e-rank-two',
      'sort-a-legacy',
      'sort-b-unranked',
    ]);
    expect(all.data.items.every((item) => !Object.hasOwn(item, 'bestsellerRank'))).toBe(true);
    expect(ids(await ranking('view=bestsellers'))).toEqual([
      'sort-c-rank-one',
      'sort-d-rank-one',
      'sort-e-rank-two',
    ]);

    await mutate('patch', '/products/sort-c-rank-one', { bestsellerRank: null }).expect(200);
    expect(ids(await ranking('sort=bestselling'))).toEqual([
      'sort-d-rank-one',
      'sort-e-rank-two',
      'sort-a-legacy',
      'sort-b-unranked',
      'sort-c-rank-one',
    ]);
    expect(ids(await ranking('view=bestsellers'))).toEqual(['sort-d-rank-one', 'sort-e-rank-two']);
  });

  it('counts and atomically edits collection membership, preserving archived links', async () => {
    const slug = 'adm02-membership';
    const product = 'adm02-member';
    await mutate('post', '/collections', { slug, name: 'ADM-02 membership' }).expect(201);
    await mutate('post', '/products', {
      id: product,
      slug: product,
      name: 'Member',
      description: 'Fixture',
      category: root.slug,
    }).expect(201);
    const path = '/collections/' + slug + '/products';
    await mutate('patch', path, { add: [product, 'adm02-missing'] }).expect(404);
    expect((await adminGet(path).expect(200)).body.meta.totalItems).toBe(0);
    await mutate('patch', path, { add: [product], remove: [product] }).expect(400);
    const add = await mutate('patch', path, { add: [product] }).expect(200);
    expect(add.body.data.membership).toEqual({ slug, linkedProductCount: 1, modifiedProducts: 1 });
    expect(
      (await mutate('patch', path, { add: [product] }).expect(200)).body.data.membership
        .modifiedProducts,
    ).toBe(0);
    expect((await adminGet(path).expect(200)).body.data.items[0].id).toBe(product);
    expect((await adminGet(path + '?page=2&pageSize=1').expect(200)).body.meta.totalItems).toBe(1);
    expect(
      (await adminGet('/collections').expect(200)).body.data.items.find((row) => row.slug === slug)
        .linkedProductCount,
    ).toBe(1);
    await mutate('delete', '/collections/' + slug).expect(409);
    await mutate('patch', '/products/' + product, { status: 'archived' }).expect(200);
    await mutate('patch', path, { remove: [product] }).expect(409);
    const archive = await mutate('delete', '/collections/' + slug).expect(200);
    expect(archive.body.data.collection).toMatchObject({
      status: 'archived',
      linkedProductCount: 1,
    });
    expect(
      (await adminGet('/collections/' + slug).expect(200)).body.data.collection.linkedProductCount,
    ).toBe(1);
    await mutate('post', '/collections', { slug, name: 'Duplicate' }).expect(409);
  });

  it('protects category dependencies and exposes inventory filter totals and variant labels', async () => {
    const rootSlug = 'adm02-root';
    const child = '/categories/' + rootSlug + '/subcategories/adm02-child';
    await mutate('post', '/categories', { slug: rootSlug, name: 'Root' }).expect(201);
    await mutate('post', '/categories/' + rootSlug + '/subcategories', {
      slug: 'adm02-child',
      name: 'Child',
    }).expect(201);
    await mutate('delete', '/categories/' + rootSlug).expect(409);
    await mutate('delete', child).expect(200);
    await mutate('delete', '/categories/' + rootSlug).expect(200);
    await mutate('patch', child, { name: 'Read-only' }).expect(409);

    const variants = '/inventory?productId=' + productId + '&status=active';
    const low = await adminGet(variants + '&stock=low_stock&pageSize=1').expect(200);
    expect(low.body.meta.totalItems).toBeGreaterThan(0);
    expect(low.body.data.items[0]).toMatchObject({
      productId,
      productName: 'Lumière Band',
      initialized: true,
      lowStock: true,
      options: expect.any(Object),
      lowStockThreshold: 3,
    });
    const uninitialized = await adminGet(variants + '&stock=uninitialized').expect(200);
    expect(
      uninitialized.body.data.items.some((item) => item.variantId === 'public-variant-c'),
    ).toBe(true);
    const empty = await adminGet('/inventory?productId=adm02-unknown&stock=out_of_stock').expect(
      200,
    );
    expect(empty.body.meta.totalItems).toBe(0);
    await adminGet(variants + '&stock=all').expect(400);
  });

  it('keeps settings writes revision-safe and only validates pending commercial proposals', async () => {
    const initial = await adminGet('/settings').expect(200);
    expect(initial.body.data.settings).toMatchObject({
      general: { revision: 0, currency: 'INR', market: 'IN' },
      commercialPurchasingEnabled: false,
      codEnabled: false,
    });
    await get('/admin/settings').set('Cookie', customerCookie).expect(401);
    await request(app)
      .patch(api + '/admin/settings/general')
      .set('Cookie', adminCookie)
      .send({ expectedRevision: 0, displayName: 'Missing origin' })
      .expect(403);
    await mutate('patch', '/settings/general', { expectedRevision: 0, currency: 'USD' }).expect(
      400,
    );
    await mutate('patch', '/settings/general', {
      expectedRevision: 0,
      timezone: 'Unrecognized/Zone',
    }).expect(400);
    const results = await Promise.all([
      mutate('patch', '/settings/general', { expectedRevision: 0, timezone: 'Asia/Kolkata' }),
      mutate('patch', '/settings/general', {
        expectedRevision: 0,
        displayName: 'Fixture operations',
      }),
    ]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    const saved = results.find(({ status }) => status === 200).body.data.general;
    expect((await adminGet('/settings').expect(200)).body.data.settings.general).toEqual(saved);
    const audit = await mongoose.connection.db
      .collection(catalogueControlCollection)
      .findOne({ _id: 'store-settings-audit-1' });
    expect(audit).toMatchObject({
      revision: 1,
      changed: expect.any(Array),
      actorId: expect.any(String),
    });

    const proposal = {
      section: 'payments',
      proposal: { provider: 'fixture-pay', currency: 'INR', codRequested: true },
    };
    const preview = await mutate('post', '/settings/proposals/validate', proposal).expect(200);
    expect(preview.body.data.validation).toEqual({
      section: 'payments',
      valid: true,
      persisted: false,
    });
    await mutate('post', '/settings/proposals/validate', {
      ...proposal,
      proposal: { ...proposal.proposal, secret: 'synthetic' },
    }).expect(400);
    expect((await adminGet('/settings').expect(200)).body.data.settings).toMatchObject({
      general: { revision: 1 },
      commercialPurchasingEnabled: false,
      codEnabled: false,
    });
  });

  it('validates media uploads, edits and safely replaces product references through an isolated provider stub', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const rootPath = '/admin/media/products/' + productId;
    const addPath = rootPath + '/images?alt=Fixture%20detail&role=detail';
    const upload = (target, method, path, file, type = 'image/png') => {
      const client = request(target);
      return client[method](api + path)
        .set('Cookie', adminCookie)
        .set('Origin', adminOrigin)
        .set('Content-Type', type)
        .send(file);
    };
    await upload(app, 'post', addPath, png).expect(503);

    const configured = createApp({
      config: testConfig({
        CATALOGUE_MEDIA_ORIGINS: media + ',https://res.cloudinary.com',
        AYRA_CLOUDINARY_UPLOADS_ENABLED: 'true',
        CLOUDINARY_CLOUD_NAME: 'adm02-fixture',
        CLOUDINARY_API_KEY: 'fixture-key',
        CLOUDINARY_API_SECRET: 'fixture-secret',
      }),
      authService,
      catalogueWrites: true,
      logger: silentLogger,
    });

    const provider = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (url, requestOptions) => {
        expect(url).toBe('https://api.cloudinary.com/v1_1/adm02-fixture/image/upload');
        expect(requestOptions.redirect).toBe('error');
        expect(requestOptions.headers.Authorization).toBe(
          'Basic ' + Buffer.from('fixture-key:fixture-secret').toString('base64'),
        );
        expect(requestOptions.body.get('overwrite')).toBe('false');
        const publicId = requestOptions.body.get('public_id');
        expect(publicId).toMatch(/^ayra-adm02\/[a-f0-9-]+$/);
        return Response.json({
          public_id: publicId,
          resource_type: 'image',
          type: 'upload',
          format: 'png',
          version: 123,
          secure_url:
            'https://res.cloudinary.com/adm02-fixture/image/upload/v123/' + publicId + '.png',
        });
      });

    try {
      await request(configured)
        .post(api + addPath)
        .set('Cookie', customerCookie)
        .set('Origin', adminOrigin)
        .set('Content-Type', 'image/png')
        .send(png)
        .expect(401);
      await upload(configured, 'post', addPath, Buffer.from('invalid')).expect(400);
      await upload(configured, 'post', addPath, png, 'image/svg+xml').expect(415);
      await upload(
        configured,
        'post',
        addPath,
        Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)]),
      ).expect(413);
      expect(provider).not.toHaveBeenCalled();
      const created = await upload(configured, 'post', addPath, png).expect(201);
      const detail = created.body.data.media.images.find(({ role }) => role === 'detail');
      const imagePath = '/media/products/' + productId + '/images/' + detail.id;
      const edit = (method, path, body) => {
        const client = request(configured);
        return client[method](api + '/admin' + path)
          .set('Cookie', adminCookie)
          .set('Origin', adminOrigin)
          .send(body);
      };
      await edit('patch', imagePath, { role: 'primary', alt: 'Promoted' }).expect(200);
      await edit('delete', imagePath).expect(409);
      await upload(
        configured,
        'put',
        '/admin' + imagePath + '?alt=Invalid&role=detail',
        png,
      ).expect(409);
      expect(provider).toHaveBeenCalledTimes(1);
      const list = await request(configured)
        .get(api + '/admin/media?productId=' + productId + '&role=primary')
        .set('Cookie', adminCookie)
        .expect(200);
      expect(list.body.meta.totalItems).toBe(1);
      expect(list.body.data.items[0].images).toEqual([
        { ...detail, alt: 'Promoted', role: 'primary' },
      ]);
      const replacement = await upload(
        configured,
        'put',
        '/admin' + imagePath + '?alt=Replacement',
        png,
      ).expect(200);
      const gallery = replacement.body.data.media.images;
      const primary = gallery.find(({ role }) => role === 'primary');
      expect(primary).toMatchObject({ alt: 'Replacement' });
      expect(primary.id).not.toBe(detail.id);
      expect(gallery.some(({ id }) => id === detail.id)).toBe(false);
      await edit('delete', imagePath).expect(404);
      await edit(
        'delete',
        '/media/products/' +
          productId +
          '/images/' +
          gallery.find(({ role }) => role !== 'primary').id,
      ).expect(200);
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      provider.mockRestore();
    }
  });
  it('reports missing inventory storage separately from genuine zero stock', async () => {
    const path = '/inventory?productId=adm02-unknown';
    expect((await adminGet(path).expect(200)).body.meta.totalItems).toBe(0);
    await Inventory.collection.drop();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 6000);
    try {
      const response = await adminGet(path).expect(503);
      expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      clock.mockRestore();
    }
  });
});
