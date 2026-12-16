import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../app.js';
import { createDatabase } from '../../config/database.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { AuthSession } from '../../models/AuthSession.js';
import { Category } from '../../models/Category.js';
import { CheckoutQuote } from '../../models/CheckoutQuote.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { User } from '../../models/User.js';
import { adminAccountKey } from '../../services/auth/adminIdentity.js';
import { createAuthService } from '../../services/auth/authService.js';
import {
  catalogueControlCollection,
  catalogueModels,
} from '../../services/catalogue/writeStorage.js';
import { checkCommerceStorage, commerceModels } from '../../services/commerce/storage.js';
import { silentLogger, testConfig } from '../helpers.js';

const shop = 'http://localhost:5173';
const adminOrigin = 'http://localhost:5174';
const api = '/api/v1';
const delivery = {
  line1: 'Fixture Pay Later Lane',
  line2: null,
  city: 'Pune',
  state: 'Maharashtra',
  pinCode: '411001',
  country: 'IN',
};
const contact = {
  fullName: 'Pay Later Fixture',
  email: 'pay-later-shopper@example.test',
  mobile: '9876543210',
};
const makeKey = () => randomUUID();

describe('Pay-later commercial orders using an isolated replica set', () => {
  let db;
  let app;
  let offApp;
  let demoApp;
  let authService;
  let root;
  let itemNumber = 0;
  let clock = Date.now();
  const cookies = {};

  function get(path, { cookies: cookie, target = app } = {}) {
    let call = request(target).get(api + path);
    if (cookie) call = call.set('Cookie', cookie);
    return call;
  }

  function send(method, path, body, { cookies: cookie, key, origin = shop, target = app } = {}) {
    const client = request(target);
    let call = client[method](api + path).set('Origin', origin);
    if (cookie) call = call.set('Cookie', cookie);
    if (key) call = call.set('Idempotency-Key', key);
    if (body !== undefined) call = call.send(body);
    return call;
  }

  async function inventory(amount, { pricePaise = 250000, saleEnabled = true } = {}) {
    itemNumber += 1;
    const productId = 'pay-later-product-' + itemNumber;
    const product = await Product.create({
      publicId: productId,
      slug: productId,
      name: 'Pay Later Fixture ' + itemNumber,
      description: 'Isolated synthetic data',
      categoryId: root._id,
      status: 'active',
    });
    const variant = await ProductVariant.create({
      publicId: 'opaque-' + randomUUID(),
      productId: product._id,
      pricePaise,
      status: 'active',
      saleEnabled,
      options: { finish: 'polished' },
    });
    const stock = await Inventory.create({ variantId: variant._id, availableStock: amount });
    return {
      line: { productId, variantId: variant.publicId, quantity: 1 },
      stockId: stock._id,
    };
  }

  const balance = (item) =>
    Inventory.findById(item.stockId).select('-_id availableStock reservedStock').lean();
  const checkout = (lines) => ({ contact, deliveryAddress: delivery, lines });
  const quote = async (lines, cookie = cookies.alice, target = app) =>
    (
      await send('post', '/checkout/quote', checkout(lines), { cookies: cookie, target }).expect(
        200,
      )
    ).body.data.quote;
  const place = (snapshot, cookie = cookies.alice, key = makeKey(), target = app) =>
    send('post', '/orders', { quoteId: snapshot.quoteId }, { cookies: cookie, key, target });
  const placed = async (lines, cookie = cookies.alice) =>
    (await place(await quote(lines, cookie), cookie).expect(201)).body.data.order;
  const admin = (method, path, body) =>
    send(method, '/admin/orders' + path, body, { cookies: cookies.admin, origin: adminOrigin });
  const adminGet = (path) => get('/admin/orders' + path, { cookies: cookies.admin });

  beforeAll(async () => {
    const target = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = requireTestDatabaseUri(
      target.replace(/[^/]+$/, 'paylater_' + randomUUID().replaceAll('-', '') + '_test'),
    );
    db = createDatabase({
      uri,
      directConnection: true,
      logger: silentLogger,
      serverSelectionTimeoutMS: 4000,
      maxPoolSize: 10,
    });
    await db.connect();
    for (const Model of [...catalogueModels, ...commerceModels, User, AuthSession])
      await Model.createIndexes();
    await mongoose.connection.db
      .collection(catalogueControlCollection)
      .insertOne({ _id: 'catalogue', revision: 0 });
    const ready = await checkCommerceStorage();
    if (!ready) throw new Error('Pay-later live tests require declared commerce indexes');

    authService = createAuthService();
    for (const name of ['alice', 'bob', 'admin']) {
      const account = await User.create({
        email: name === 'admin' ? adminAccountKey(name) : name + '@pay-later.example.test',
        fullName: name,
        role: name === 'admin' ? name : 'customer',
        emailVerifiedAt: new Date(),
        passwordHash: 'test-only-no-login',
      });
      const session = await authService.sessions.issue(account);
      cookies[name] = (name === 'admin' ? 'ayra_admin_session=' : 'ayra_session=') + session.secret;
    }
    root = await Category.create({ name: 'Fixtures', slug: 'fixtures', status: 'active' });

    const build = (env) =>
      createApp({
        config: testConfig({ AUTH_RATE_LIMIT_MAX: '100', ...env }),
        logger: silentLogger,
        authService,
        commerceWrites: ready,
        commerceClock: () => clock,
      });
    // No sandbox policy is injected: pay-later must work on its own flag.
    app = build({ PAY_LATER_ORDERS_ENABLED: 'true', ONLINE_PAYMENTS_ENABLED: 'false' });
    offApp = build({});
    demoApp = build({ PAY_LATER_ORDERS_ENABLED: 'true', DEMONSTRATION_AVAILABILITY: 'true' });
  });

  afterAll(async () => db?.disconnect());

  it('fails closed with the flag off: no quote, no order, no stock movement', async () => {
    const item = await inventory(3);
    const snapshot = await quote([item.line], cookies.alice, offApp);
    expect(snapshot).toMatchObject({ status: 'incomplete', quoteId: null, paymentMethod: null });
    expect(snapshot.blockers).toContain('PAYMENT_PROVIDER_UNAVAILABLE');
    await place({ quoteId: randomUUID() }, cookies.alice, makeKey(), offApp).expect(503);
    expect(await CheckoutQuote.countDocuments()).toBe(0);
    expect(await CommerceOrder.countDocuments()).toBe(0);
    expect(await balance(item)).toEqual({ availableStock: 3, reservedStock: 0 });
  });

  it('keeps demonstration stock non-payable even with pay-later on', async () => {
    const demo = await inventory(0, { saleEnabled: false });
    const snapshot = await quote([demo.line], cookies.alice, demoApp);
    expect(snapshot).toMatchObject({ status: 'incomplete', quoteId: null });
    expect(snapshot.blockers).toContain('COMMERCIAL_PURCHASING_DISABLED');
    expect(await CommerceOrder.countDocuments()).toBe(0);
  });

  it('persists a confirmed pay-later order, commits stock and replays one idempotent key', async () => {
    const item = await inventory(5);
    const snapshot = await quote([{ ...item.line, quantity: 2 }]);
    expect(snapshot).toMatchObject({
      status: 'payable',
      sandbox: false,
      paymentMethod: 'pay_later',
      shippingConfirmation: 'pending_team',
      taxConfirmation: 'pending_team',
      blockers: [],
      totals: {
        merchandiseSubtotalPaise: 500000,
        shippingPaise: 0,
        taxPaise: 0,
        discountPaise: 0,
        payablePaise: 500000,
        currency: 'INR',
      },
    });
    expect(snapshot.guestToken).toBeUndefined();

    const key = makeKey();
    const [first, replay] = await Promise.all([
      place(snapshot, cookies.alice, key),
      place(snapshot, cookies.alice, key),
    ]);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.data.order).toEqual(first.body.data.order);
    const order = first.body.data.order;
    const day = new Date(clock).toISOString().slice(0, 10).replaceAll('-', '');
    expect(order).toMatchObject({
      orderNumber: 'AJ-' + day + '-0001',
      sandbox: false,
      orderState: 'confirmed',
      paymentState: 'pending',
      paymentMethod: 'pay_later',
    });

    const stored = await CommerceOrder.findOne({ publicId: order.id })
      .select('+ownerKey +requestKey')
      .lean();
    expect(stored).toMatchObject({
      orderNumber: order.orderNumber,
      sandbox: false,
      paymentMethod: 'pay_later',
      amountPaidPaise: 0,
      orderState: 'confirmed',
      paymentState: 'pending',
      fulfilmentState: 'unfulfilled',
      refundState: 'none',
      shippingConfirmation: 'pending_team',
      taxConfirmation: 'pending_team',
      requestKey: key,
      reservation: { state: 'committed' },
      totals: { payablePaise: 500000 },
      contact: { email: contact.email, mobile: '+919876543210' },
      deliveryAddress: { line1: delivery.line1, pinCode: '411001' },
    });
    expect(stored.lines).toEqual([
      expect.objectContaining({ ...item.line, quantity: 2, unitPricePaise: 250000 }),
    ]);
    expect(stored.audit.map(({ event }) => event)).toEqual(['placed', 'confirmed']);
    expect(await CommerceOrder.countDocuments({ quoteId: snapshot.quoteId })).toBe(1);
    expect((await CheckoutQuote.findOne({ publicId: snapshot.quoteId })).consumedAt).toBeInstanceOf(
      Date,
    );
    expect(await balance(item)).toEqual({ availableStock: 3, reservedStock: 0 });

    await place(snapshot).expect(409);
    await place(await quote([item.line]), cookies.alice, key).expect(409);
    await send('post', '/orders/' + order.id + '/payment', undefined, {
      cookies: cookies.alice,
    }).expect(503);
    expect(await balance(item)).toEqual({ availableStock: 3, reservedStock: 0 });
  });

  it('lets only the owner and an administrator retrieve the persisted order', async () => {
    const item = await inventory(2);
    const order = await placed([item.line]);

    const mine = await get('/me/orders', { cookies: cookies.alice }).expect(200);
    expect(mine.body.data.items.map(({ id }) => id)).toContain(order.id);
    const detail = await get('/me/orders/' + order.id, { cookies: cookies.alice }).expect(200);
    expect(detail.body.data.order).toMatchObject({
      id: order.id,
      orderNumber: order.orderNumber,
      paymentMethod: 'pay_later',
      contact: { email: contact.email },
    });
    expect(detail.body.data.order).not.toHaveProperty('audit');
    await get('/me/orders/' + order.id, { cookies: cookies.bob }).expect(404);
    await get('/admin/orders/' + order.id, { cookies: cookies.alice }).expect(401);

    const byId = await adminGet('/' + order.id).expect(200);
    expect(byId.body.data.order).toMatchObject({
      orderNumber: order.orderNumber,
      paymentMethod: 'pay_later',
      orderState: 'confirmed',
      paymentState: 'pending',
      reservation: { state: 'committed' },
      contact: { email: contact.email },
      deliveryAddress: { line1: delivery.line1 },
    });
    expect(byId.body.data.order.audit.map(({ event }) => event)).toEqual(['placed', 'confirmed']);

    for (const query of [
      '?orderNumber=' + order.orderNumber,
      '?q=' + order.orderNumber,
      '?id=' + order.id,
    ]) {
      const list = await adminGet(query).expect(200);
      expect(list.body.meta.totalItems, query).toBe(1);
      expect(list.body.data.items[0]).toMatchObject({
        id: order.id,
        reservationState: 'committed',
      });
    }
    const filtered = await adminGet('?paymentMethod=pay_later&orderState=confirmed').expect(200);
    expect(filtered.body.data.items.map(({ id }) => id)).toContain(order.id);
    expect(filtered.text).not.toContain(contact.email);
    const byEmail = await adminGet('?q=' + encodeURIComponent(contact.email.toUpperCase()));
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.data.items.map(({ id }) => id)).toContain(order.id);

    const stats = await adminGet('/stats').expect(200);
    expect(stats.body.data.stats.payLaterPaymentPending).toBeGreaterThanOrEqual(2);
    expect(stats.body.data.stats.capabilities).toEqual({
      payLaterOrders: true,
      onlinePayments: false,
    });
    await admin('post', '/' + order.id + '/notes', { body: 'Call customer to confirm delivery' })
      .expect(200)
      .expect(({ body }) => expect(body.data.order.adminNotes).toHaveLength(1));
  });

  it('restores committed stock exactly once on customer cancellation with a reason', async () => {
    const item = await inventory(4);
    const order = await placed([{ ...item.line, quantity: 3 }]);
    expect(await balance(item)).toEqual({ availableStock: 1, reservedStock: 0 });
    const path = '/orders/' + order.id + '/cancellation';

    await send('post', path, { reason: 'Changed my mind' }, { cookies: cookies.bob }).expect(404);
    await send('post', path, undefined, { cookies: cookies.alice }).expect(409);
    expect(await balance(item)).toEqual({ availableStock: 1, reservedStock: 0 });
    for (let i = 0; i < 2; i++) {
      const response = await send(
        'post',
        path,
        { reason: 'Changed my mind' },
        { cookies: cookies.alice },
      ).expect(200);
      expect(response.body.data.order).toMatchObject({
        orderState: 'cancelled',
        cancelledBy: 'customer',
        cancellationReason: 'Changed my mind',
      });
    }
    expect(await balance(item)).toEqual({ availableStock: 4, reservedStock: 0 });
    const stored = await CommerceOrder.findOne({ publicId: order.id }).lean();
    expect(stored.reservation.state).toBe('released');
    expect(stored.audit.map(({ event }) => event)).toEqual(['placed', 'confirmed', 'cancelled']);
  });

  it('lets an administrator cancel during processing and restore stock, but not after shipping', async () => {
    const item = await inventory(2);
    const processing = await placed([item.line]);
    await admin('post', '/' + processing.id + '/fulfilment', { action: 'prepare' }).expect(200);
    await send(
      'post',
      '/orders/' + processing.id + '/cancellation',
      { reason: 'Too late for customer' },
      { cookies: cookies.alice },
    ).expect(409);
    await admin('post', '/' + processing.id + '/cancellation').expect(409);
    expect(await balance(item)).toEqual({ availableStock: 1, reservedStock: 0 });
    const cancelled = await admin('post', '/' + processing.id + '/cancellation', {
      reason: 'Stone unavailable after inspection',
    }).expect(200);
    expect(cancelled.body.data.order).toMatchObject({
      orderState: 'cancelled',
      cancelledBy: 'admin',
      reservation: { state: 'released' },
    });
    expect(await balance(item)).toEqual({ availableStock: 2, reservedStock: 0 });
  });

  it('fulfils pay-later orders through prepare, pack, ship and deliver without restocking', async () => {
    const item = await inventory(2);
    const order = await placed([item.line]);
    const step = (body) => admin('post', '/' + order.id + '/fulfilment', body);
    await step({ action: 'pack' }).expect(409);
    await step({ action: 'prepare' }).expect(200);
    await step({ action: 'pack' }).expect(200);
    const ship = { action: 'ship', carrierReference: 'fixture-courier', trackingReference: 'TRK1' };
    await step(ship).expect(200);
    await step({ ...ship, trackingReference: 'ALTERED' }).expect(409);
    await admin('post', '/' + order.id + '/cancellation', { reason: 'Late request' }).expect(409);
    const delivered = await step({ action: 'deliver' }).expect(200);
    expect(delivered.body.data.order).toMatchObject({
      fulfilmentState: 'delivered',
      paymentState: 'pending',
      shipment: { carrierReference: 'fixture-courier', trackingReference: 'TRK1' },
    });
    expect(await balance(item)).toEqual({ availableStock: 1, reservedStock: 0 });
  });

  it('prevents overselling and allocates distinct order numbers under concurrency', async () => {
    const scarce = await inventory(1);
    const [first, second] = [await quote([scarce.line]), await quote([scarce.line], cookies.bob)];
    const attempts = await Promise.all([place(first), place(second, cookies.bob)]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await balance(scarce)).toEqual({ availableStock: 0, reservedStock: 0 });
    const rejected = attempts.find(({ status }) => status === 409);
    const losingQuote = rejected === attempts[0] ? first : second;
    expect(await CommerceOrder.exists({ quoteId: losingQuote.quoteId })).toBeNull();

    const plenty = await inventory(10);
    const quotes = [];
    for (let i = 0; i < 5; i++) quotes.push(await quote([plenty.line]));
    const results = await Promise.all(quotes.map((snapshot) => place(snapshot)));
    expect(results.map(({ status }) => status)).toEqual([201, 201, 201, 201, 201]);
    const numbers = results.map(({ body }) => body.data.order.orderNumber);
    expect(new Set(numbers).size).toBe(5);
    expect(numbers.every((number) => /^AJ-\d{8}-\d{4}$/.test(number))).toBe(true);
    expect(await balance(plenty)).toEqual({ availableStock: 5, reservedStock: 0 });
    const sequence = await mongoose.connection.db
      .collection('commerce_order_sequences')
      .findOne({ _id: numbers[0].slice(0, 11) });
    expect(sequence.seq).toBe(await CommerceOrder.countDocuments({ paymentMethod: 'pay_later' }));
  });

  it('rejects an expired pay-later quote without moving stock', async () => {
    const item = await inventory(2);
    const snapshot = await quote([item.line]);
    clock += 16 * 60_000;
    await place(snapshot).expect(409);
    expect(await balance(item)).toEqual({ availableStock: 2, reservedStock: 0 });
  });

  it('requires confirmed charges before manual payment and marks paid only when balance clears', async () => {
    const pricePaise = 250000;
    const item = await inventory(3, { pricePaise });
    const order = await placed([{ ...item.line, quantity: 1 }]);
    const path = '/' + order.id + '/manual-payments';
    const chargesPath = '/' + order.id + '/charges';
    const key = 'manual-pay-' + order.id.slice(0, 8);

    await admin('post', path, {
      amountPaise: 100,
      method: 'cash',
      requestKey: key,
      confirm: true,
    }).expect(409);

    await admin('post', chargesPath, {
      shippingPaise: 5000,
      taxPaise: 0,
      confirm: true,
      note: 'Local courier',
    }).expect(200);

    const detail = await adminGet('/' + order.id).expect(200);
    expect(detail.body.data.order.chargeConfirmation).toMatchObject({
      status: 'confirmed',
      shippingPaise: 5000,
      payablePaise: pricePaise + 5000,
      outstandingPaise: pricePaise + 5000,
      chargesDetermined: true,
    });

    const payable = pricePaise + 5000;
    const first = Math.floor(payable / 2);
    const partial = await admin('post', path, {
      amountPaise: first,
      method: 'bank_transfer',
      reference: 'NEFT-TEST-1',
      requestKey: key,
      confirm: true,
      note: 'Customer paid half by NEFT',
    }).expect(200);
    expect(partial.body.data.order).toMatchObject({
      paymentState: 'pending',
      amountPaidPaise: first,
      chargeConfirmation: { outstandingPaise: payable - first },
    });
    expect(partial.body.data.order.paymentLedger).toHaveLength(1);
    expect(partial.body.data.order.paymentLedger[0]).toMatchObject({
      method: 'bank_transfer',
      source: 'manual_external',
      amountPaise: first,
    });

    await admin('post', path, {
      amountPaise: first + 1,
      method: 'cash',
      requestKey: key,
      confirm: true,
    }).expect(409);

    const replay = await admin('post', path, {
      amountPaise: first,
      method: 'bank_transfer',
      reference: 'NEFT-TEST-1',
      requestKey: key,
      confirm: true,
    }).expect(200);
    expect(replay.body.data.order.paymentLedger).toHaveLength(1);

    await admin('post', path, {
      amountPaise: payable - first + 1,
      method: 'cash',
      requestKey: key + '-over',
      confirm: true,
    }).expect(409);

    const settled = await admin('post', path, {
      amountPaise: payable - first,
      method: 'external_upi',
      reference: 'UPI-EXT-9',
      requestKey: key + '-final',
      confirm: true,
    }).expect(200);
    expect(settled.body.data.order).toMatchObject({
      paymentState: 'paid',
      amountPaidPaise: payable,
      chargeConfirmation: { outstandingPaise: 0 },
    });
    expect(settled.body.data.order.paymentLedger).toHaveLength(2);

    const denied = await send(
      'post',
      '/admin/orders' + path,
      {
        amountPaise: 100,
        method: 'cash',
        requestKey: 'customer-should-fail',
        confirm: true,
      },
      { cookies: cookies.alice, origin: adminOrigin },
    );
    expect([401, 403]).toContain(denied.status);

    const stats = await adminGet('/stats').expect(200);
    expect(stats.body.data.stats.collectedRevenuePaise).toBeGreaterThanOrEqual(payable);
  });
});
