import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../app.js';
import { createDatabase } from '../../config/database.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import {
  AdminBusinessEvent,
  businessModels,
  customerBusinessIndexes,
  Promotion,
} from '../../models/AdminBusiness.js';
import { AuthSession } from '../../models/AuthSession.js';
import { Category } from '../../models/Category.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { Product } from '../../models/Product.js';
import { User } from '../../models/User.js';
import { adminAccountKey } from '../../services/auth/adminIdentity.js';
import { createAuthService } from '../../services/auth/authService.js';
import { silentLogger, testConfig } from '../helpers.js';

const origin = 'http://localhost:5174';
const base = '/api/v1/admin';
const passwordHash = 'synthetic-test-only';

describe('ADM-03 business management on a disposable replica set', () => {
  let app;
  let enabledApp;
  let database;
  let authService;
  let admin;
  let customer;
  let adminCookie;
  let customerCookie;

  const get = (path, cookie = adminCookie, targetApp = app) =>
    request(targetApp)
      .get(base + path)
      .set('Cookie', cookie);
  const write = (method, path, body, site = origin, cookie = adminCookie, targetApp = app) => {
    const client = request(targetApp);
    return client[method](base + path)
      .set('Cookie', cookie)
      .set('Origin', site)
      .send(body);
  };

  beforeAll(async () => {
    const input = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = input.replace(/[^/]+$/, 'adm03_' + randomUUID().replaceAll('-', '') + '_test');
    database = createDatabase({
      uri: requireTestDatabaseUri(uri),
      directConnection: true,
      serverSelectionTimeoutMS: 4000,
      logger: silentLogger,
    });
    await database.connect();
    for (const model of [User, AuthSession, ...businessModels]) await model.createIndexes();
    for (const index of customerBusinessIndexes)
      await User.collection.createIndex(index.keys, index.options);
    const verified = { passwordHash, emailVerifiedAt: new Date() };
    admin = await User.create({
      ...verified,
      role: 'admin',
      email: adminAccountKey('owner-test'),
      fullName: 'Synthetic owner',
    });
    customer = await User.create({
      ...verified,
      email: 'radha@example.test',
      fullName: 'Radha Synthetic',
      mobile: '+919123456789',
    });
    await User.create({ ...verified, email: 'another@example.test', fullName: 'Radha Secondary' });
    authService = createAuthService();
    adminCookie = 'ayra_admin_session=' + (await authService.sessions.issue(admin)).secret;
    customerCookie = 'ayra_session=' + (await authService.sessions.issue(customer)).secret;
    app = createApp({
      config: testConfig({ RATE_LIMIT_MAX: '1000' }),
      logger: silentLogger,
      authService,
    });
    enabledApp = createApp({
      config: testConfig({
        RATE_LIMIT_MAX: '1000',
        ADM03_CUSTOMER_LIFECYCLE_ENABLED: 'true',
        ADM03_CUSTOMER_NOTES_ENABLED: 'true',
      }),
      logger: silentLogger,
      authService,
    });
  });

  afterAll(async () => {
    if (mongoose.connection.name?.startsWith('adm03_')) await mongoose.connection.dropDatabase();
    await database?.disconnect();
  });

  it('isolates admin and customer sessions, rejects foreign origins and strict query objects', async () => {
    await request(app)
      .get(base + '/customers')
      .expect(401);
    await get('/customers', customerCookie).expect(401);
    await get('/customers', customerCookie.replace('ayra_session=', 'ayra_admin_session=')).expect(
      401,
    );
    await get('/customers').set('Origin', 'https://untrusted.example.test').expect(403);
    await get('/customers?q[$ne]=x').expect(400);
    await get('/customers?pageSize=101').expect(400);
    await get('/customers?registeredWindow=7d&registeredFrom=2026-01-01T00:00:00Z').expect(400);
    await get('/customers/' + admin.publicId).expect(404);
  });

  it('lists only customers with stable bounded pages, normalized phone, and explicit unavailable metrics', async () => {
    const first = await get('/customers?q=Radha&pageSize=1&sortBy=fullName&sortDir=asc').expect(
      200,
    );
    const second = await get(
      '/customers?q=Radha&pageSize=1&page=2&sortBy=fullName&sortDir=asc',
    ).expect(200);
    expect(first.body.meta).toMatchObject({ total: 2, page: 1, pageSize: 1 });
    expect(first.body.data.items[0].id).not.toBe(second.body.data.items[0].id);
    expect(first.body.data.capabilities).toEqual({
      lifecycleSupported: false,
      notesSupported: false,
      addressesSupported: false,
      liveCommerceMetrics: false,
    });
    expect(first.body.data.summary).toEqual({
      totalCustomers: 2,
      newCustomers30d: 2,
      activeCustomers: 2,
      returningCustomers: null,
    });
    const phone = await get('/customers?q=9123456789').expect(200);
    expect(phone.body.data.items).toMatchObject([
      { id: customer.publicId, emailVerified: true, ordersCount: null, totalSpentPaise: null },
    ]);
    expect(JSON.stringify(phone.body)).not.toMatch(/passwordHash|authVersion|googleUid|_id/);
    await get('/customers?registeredWindow=7d').expect(200);
    await get('/customers?registeredFrom=2026-01-01T00:00:00Z').expect(200);
    const unmatched = await get('/customers?q=%5E.*').expect(200);
    expect(unmatched.body.meta.total).toBe(0);
  });

  it('blocks disabled customer mutations with 503 and zero side effects, and supports enabled policy cleanly', async () => {
    const path = '/customers/' + customer.publicId;
    await write('post', path + '/notes', { body: 'Blocked note' }, origin, customerCookie).expect(
      401,
    );
    await write(
      'post',
      path + '/notes',
      { body: 'Blocked note' },
      'https://untrusted.example.test',
    ).expect(403);
    const sessionsBefore = await AuthSession.countDocuments({ userId: customer._id });
    const eventsBefore = await AdminBusinessEvent.countDocuments({
      domain: 'customers',
      resourceId: customer.publicId,
    });

    const disabledNote = await write('post', path + '/notes', { body: 'Blocked note' }).expect(503);
    expect(disabledNote.body.error.code).toBe('SERVICE_UNAVAILABLE');
    const disabledStatus = await write('patch', path + '/status', {
      status: 'disabled',
      reason: 'Blocked lifecycle mutation',
      expectedStatus: 'active',
    }).expect(503);
    expect(disabledStatus.body.error.code).toBe('SERVICE_UNAVAILABLE');

    expect(await AuthSession.countDocuments({ userId: customer._id })).toBe(sessionsBefore);
    expect(
      await AdminBusinessEvent.countDocuments({
        domain: 'customers',
        resourceId: customer.publicId,
      }),
    ).toBe(eventsBefore);
    const untouched = await User.findById(customer._id).select('+authVersion').lean();
    expect(untouched.status).toBe('active');
    expect(untouched.authVersion).toBe(customer.authVersion);
    const disabledList = await get('/customers?pageSize=1').expect(200);
    expect(disabledList.body.data.capabilities).toEqual({
      lifecycleSupported: false,
      notesSupported: false,
      addressesSupported: false,
      liveCommerceMetrics: false,
    });
    const disabledDetails = await get(path).expect(200);
    expect(disabledDetails.body.data.customer).toMatchObject({
      status: 'active',
      addresses: null,
      notes: null,
    });

    await write(
      'post',
      path + '/notes',
      { body: 'Synthetic internal note' },
      'https://untrusted.example.test',
      adminCookie,
      enabledApp,
    ).expect(403);
    await write(
      'post',
      path + '/notes',
      { body: 'Synthetic internal note' },
      origin,
      adminCookie,
      enabledApp,
    ).expect(201);
    await write(
      'patch',
      '/customers/' + admin.publicId + '/status',
      { status: 'disabled', reason: 'Synthetic verification' },
      origin,
      adminCookie,
      enabledApp,
    ).expect(404);
    await write(
      'patch',
      path + '/status',
      { status: 'disabled', reason: 'Synthetic verification', expectedStatus: 'active' },
      origin,
      adminCookie,
      enabledApp,
    ).expect(200);
    expect(await AuthSession.countDocuments({ userId: customer._id })).toBe(0);
    expect(await AuthSession.countDocuments({ userId: admin._id })).toBe(1);
    const session = await request(enabledApp)
      .get('/api/v1/auth/session')
      .set('Cookie', customerCookie)
      .expect(200);
    expect(session.body.data.customer).toBeNull();
    const enabledList = await get('/customers?pageSize=1', adminCookie, enabledApp).expect(200);
    expect(enabledList.body.data.capabilities).toEqual({
      lifecycleSupported: true,
      notesSupported: true,
      addressesSupported: false,
      liveCommerceMetrics: false,
    });
    const details = await get(path, adminCookie, enabledApp).expect(200);
    expect(details.body.data.customer).toMatchObject({
      status: 'disabled',
      addresses: null,
      orders: [],
      notes: [{ body: 'Synthetic internal note', authorId: admin.publicId }],
    });
    const redactionCheck = await get(path).expect(200);
    expect(redactionCheck.body.data.customer.notes).toBeNull();
    await write(
      'patch',
      path + '/status',
      { status: 'active', reason: 'Synthetic verification', expectedStatus: 'active' },
      origin,
      adminCookie,
      enabledApp,
    ).expect(409);
    await write(
      'patch',
      path + '/status',
      { status: 'active', reason: 'Synthetic verification', expectedStatus: 'disabled' },
      origin,
      adminCookie,
      enabledApp,
    ).expect(200);
    const audit = await get('/access/audit').expect(200);
    expect(audit.body.data.items.map((item) => item.action)).toContain('customer.note_created');
    expect(JSON.stringify(audit.body)).not.toContain('Synthetic internal note');
  });

  it('returns bounded owned sandbox order summaries without contact or delivery details', async () => {
    const syntheticOrder = {
      publicId: 'synthetic-order',
      customerId: customer._id,
      placedAt: new Date(),
      orderState: 'confirmed',
      fulfilmentState: 'unfulfilled',
      paymentState: 'paid',
      totals: { payablePaise: 2500 },
      sandbox: true,
      contact: { email: 'private-order@example.test' },
    };
    await CommerceOrder.collection.insertMany([
      syntheticOrder,
      { ...syntheticOrder, publicId: 'unrelated-order', customerId: admin._id },
    ]);
    const details = await get('/customers/' + customer.publicId).expect(200);
    expect(details.body.data.customer.orders).toMatchObject([
      { publicId: 'synthetic-order', sandbox: true, totalPaise: 2500 },
    ]);
    expect(details.body.data.customer.ordersCount).toBeNull();
    expect(JSON.stringify(details.body)).not.toMatch(
      /private-order|unrelated-order|deliveryAddress/,
    );
  });

  it('deduplicates codes, enforces revisions and previews eligibility without reserving redemptions', async () => {
    const category = await Category.create({
      slug: 'synthetic',
      name: 'Synthetic',
      status: 'active',
    });
    const product = await Product.create({
      publicId: 'synthetic-product',
      slug: 'synthetic-product',
      name: 'Synthetic product',
      description: 'Synthetic catalogue product fixture',
      categoryId: category._id,
      status: 'active',
    });
    const input = {
      name: 'Synthetic ten percent',
      code: ' synthetic-10 ',
      discountType: 'percentage',
      discountValue: 10.25,
      startsAt: '2020-01-01T00:00:00+05:30',
      minPurchasePaise: 1000,
      maxDiscountPaise: 300,
      applicability: { scope: 'categories', targetIds: ['synthetic'] },
      eligibility: { mode: 'selected_customers', customerIds: [customer.publicId] },
      usageLimits: { totalLimit: 10, perCustomerLimit: 1 },
    };
    const duplicate = await Promise.all([
      write('post', '/discounts', input),
      write('post', '/discounts', { ...input, code: 'SYNTHETIC-10' }),
    ]);
    expect(duplicate.map((response) => response.status).sort()).toEqual([201, 409]);
    const created = duplicate.find((response) => response.status === 201).body.data.discount;
    expect(created).toMatchObject({
      code: 'SYNTHETIC-10',
      status: 'disabled',
      startsAt: '2019-12-31T18:30:00.000Z',
    });
    const path = '/discounts/' + created.id;
    await write('post', '/discounts', {
      ...input,
      code: 'SYNTHETIC-11',
      eligibility: { mode: 'first_order', customerIds: [] },
    }).expect(400);
    const edits = await Promise.all([
      write('patch', path, { revision: 0, name: 'Synthetic update A' }),
      write('patch', path, { revision: 0, name: 'Synthetic update B' }),
    ]);
    expect(edits.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(
      edits.find((response) => response.status === 200).body.data.discount.maxDiscountPaise,
    ).toBe(300);
    await write('patch', path + '/status', { isActive: true, revision: 1 }).expect(200);
    const items = [{ productId: product.publicId, subtotalPaise: 3500 }];
    const denied = await write('post', path + '/preview', { items }).expect(200);
    expect(denied.body.data.preview).toMatchObject({
      eligible: false,
      reason: 'customer_ineligible',
    });
    const allowed = await write('post', path + '/preview', {
      items,
      customerId: customer.publicId,
    }).expect(200);
    expect(allowed.body.data.preview).toMatchObject({
      eligible: true,
      discountPaise: 300,
      applied: false,
      redemptionReserved: false,
    });
    expect(await Promotion.findOne({ publicId: created.id }).distinct('redemptionCount')).toEqual([
      0,
    ]);
    const active = await get('/discounts?status=active').expect(200);
    expect(active.body.meta.total).toBe(1);
    await write('delete', path, { revision: 2 }).expect(200);
    await write('patch', path + '/status', { isActive: true, revision: 3 }).expect(409);
    const fixed = await write('post', '/discounts', {
      name: 'Synthetic fixed privilege',
      code: 'SYNTHETIC-FIXED-500',
      discountType: 'fixed',
      discountValue: 12550,
      maxDiscountPaise: null,
      minPurchasePaise: 0,
      applicability: { scope: 'all', targetIds: [] },
      eligibility: { mode: 'all', customerIds: [] },
      usageLimits: { totalLimit: null, perCustomerLimit: null },
      startsAt: '2026-01-01T00:00:00Z',
      endsAt: null,
    }).expect(201);
    expect(fixed.body.data.discount).toMatchObject({
      code: 'SYNTHETIC-FIXED-500',
      maxDiscountPaise: null,
      usageLimits: { totalLimit: null, perCustomerLimit: null },
    });
    const uncappedPct = await write('post', '/discounts', {
      name: 'Synthetic uncapped percentage',
      code: 'SYNTHETIC-20-OPEN',
      discountType: 'percentage',
      discountValue: 20,
      maxDiscountPaise: null,
      minPurchasePaise: 0,
      applicability: { scope: 'all', targetIds: [] },
      eligibility: { mode: 'all', customerIds: [] },
      usageLimits: { totalLimit: 5, perCustomerLimit: null },
      startsAt: '2026-01-01T00:00:00Z',
      endsAt: null,
    }).expect(201);
    const cappedUpdate = await write('patch', '/discounts/' + uncappedPct.body.data.discount.id, {
      revision: 0,
      maxDiscountPaise: 5000,
    }).expect(200);
    expect(cappedUpdate.body.data.discount.maxDiscountPaise).toBe(5000);
    const clearedCap = await write('patch', '/discounts/' + uncappedPct.body.data.discount.id, {
      revision: 1,
      maxDiscountPaise: null,
      usageLimits: { totalLimit: null, perCustomerLimit: null },
    }).expect(200);
    expect(clearedCap.body.data.discount).toMatchObject({
      maxDiscountPaise: null,
      usageLimits: { totalLimit: null, perCustomerLimit: null },
    });
    for (const invalidBody of [
      { ...input, code: 'BAD-ZERO-CAP', maxDiscountPaise: 0 },
      { ...input, code: 'BAD-DEC-CAP', maxDiscountPaise: 10.5 },
      { ...input, code: 'BAD-ZERO-LIM', usageLimits: { totalLimit: 0, perCustomerLimit: null } },
      { ...input, code: 'BAD-STR-LIM', usageLimits: { totalLimit: '10', perCustomerLimit: null } },
    ]) {
      await write('post', '/discounts', invalidBody).expect(400);
    }
    expect(
      await AdminBusinessEvent.countDocuments({ domain: 'discounts', resourceId: created.id }),
    ).toBe(4);
  });

  it('keeps staff changes unavailable and preserves the existing owner session and role', async () => {
    const access = await get('/access').expect(200);
    expect(access.body.data).toMatchObject({
      staff: [{ id: admin.publicId, role: 'legacy_admin' }],
      capabilities: { proposedRolesActive: false, invitations: false, roleAssignment: false },
    });
    await write(
      'post',
      '/access/invitations',
      { role: 'store_owner' },
      origin,
      customerCookie,
    ).expect(401);
    await write('post', '/access/invitations', { role: 'store_owner' }).expect(503);
    await write('patch', '/access/staff/' + admin.publicId + '/status', {
      status: 'disabled',
    }).expect(503);
    await write('patch', '/access/staff/' + admin.publicId + '/role', {
      role: 'customer_support',
    }).expect(503);
    expect(await AuthSession.countDocuments({ userId: admin._id })).toBe(1);
    expect((await User.findById(admin._id)).status).toBe('active');
  });

  it('applies the existing API rate limit to authenticated business routes', async () => {
    const limited = createApp({
      config: testConfig({ RATE_LIMIT_MAX: '2' }),
      logger: silentLogger,
      authService,
    });
    const check = (path) =>
      request(limited)
        .get(base + path)
        .set('Cookie', adminCookie);
    await check('/customers').expect(200);
    await check('/discounts').expect(200);
    const limitedResponse = await check('/access').expect(429);
    expect(limitedResponse.body.error.code).toBe('RATE_LIMITED');
  });

  it('measures indexed directory queries with 2,500 synthetic additional customers', async () => {
    await User.collection.insertMany(
      Array.from({ length: 2500 }, (_, i) => ({
        publicId: randomUUID(),
        email: 'synthetic-' + i + '@example.test',
        fullName: 'Synthetic ' + String(i).padStart(4, '0'),
        role: 'customer',
        status: 'active',
        createdAt: new Date(1_780_000_000_000 + i * 1000),
      })),
    );
    const report = await User.find({ role: 'customer', status: 'active' })
      .sort({ createdAt: -1, publicId: -1 })
      .limit(20)
      .lean()
      .explain('executionStats');
    expect(report.executionStats.nReturned).toBe(20);
    expect(report.executionStats.totalDocsExamined).toBeLessThanOrEqual(25);
    const start = performance.now();
    const response = await get('/customers?status=active&pageSize=20').expect(200);
    expect(response.body.meta.total).toBe(2502);
    process.stdout.write(
      'ADM03_CUSTOMER_DIRECTORY ' +
        JSON.stringify({
          customerCount: response.body.meta.total,
          pageDocumentsExamined: report.executionStats.totalDocsExamined,
          pageKeysExamined: report.executionStats.totalKeysExamined,
          httpMs: Math.round(performance.now() - start),
        }) +
        '\n',
    );
  });
});
