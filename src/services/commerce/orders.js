import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { CheckoutQuote } from '../../models/CheckoutQuote.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { ApiError } from '../../utils/ApiError.js';
import { digestSecret, newSecret, TOKEN_PATTERN } from '../auth/secrets.js';
import { validateCartLines } from '../catalogue/cartValidation.js';
import {
  assertCommercialPurchase,
  commercialBlockers,
} from '../catalogue/demonstrationAvailability.js';
import { pagedRows } from '../catalogue/shared.js';
import { catalogueControlCollection } from '../catalogue/writeStorage.js';
import { commerceLineDetails } from './lineDetails.js';
import { allocateOrderNumber } from './orderNumbers.js';
import { buildOrderTracking, publicOrderActivity } from './orderTracking.js';
import { payLaterPolicy } from './payLater.js';
import { reserveInventory, settleReservation } from './reservations.js';
import { activeSandboxPolicy } from './sandbox.js';
import { commerceConflict, commerceTransaction, commerceUnavailable } from './storage.js';

export function requireSandbox(policy) {
  const active = activeSandboxPolicy(policy);
  if (!active) throw commerceUnavailable('Commercial order and payment policies are unavailable');
  return active;
}

export function orderScope(actor) {
  if (actor?.customerId) return { customerId: actor.customerId };
  if (actor?.guestDigest) return { guestDigest: actor.guestDigest };
  throw ApiError.notFound('Order or quote not found');
}

const scopeKey = (actor) =>
  actor.customerId ? 'customer:' + actor.customerId : 'guest:' + actor.guestDigest;
export const guestDigestFrom = (secret) =>
  TOKEN_PATTERN.test(secret ?? '') ? digestSecret(secret) : undefined;
const newId = () => randomUUID();

export function eventAudit(order, event, actor, at, note, meta = {}) {
  const entry = { event, actor, at };
  if (note) entry.note = note;
  if (meta.previousStatus) entry.previousStatus = meta.previousStatus;
  if (meta.nextStatus) entry.nextStatus = meta.nextStatus;
  if (meta.customerMessage) entry.customerMessage = meta.customerMessage;
  order.audit = [...order.audit.slice(-31), entry];
}

export function commerceTotals(subtotal, policy) {
  const payable =
    BigInt(subtotal) +
    BigInt(policy.shippingPaise) +
    BigInt(policy.taxPaise) -
    BigInt(policy.discountPaise);
  if (
    policy.discountPaise > subtotal ||
    payable < 0n ||
    payable > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw commerceConflict('Quote totals exceed the valid range');
  }
  return {
    merchandiseSubtotalPaise: subtotal,
    shippingPaise: policy.shippingPaise,
    taxPaise: policy.taxPaise,
    discountPaise: policy.discountPaise,
    payablePaise: Number(payable),
    currency: 'INR',
  };
}

function lineFingerprint(lines, totals) {
  return digestSecret(
    JSON.stringify({
      lines: lines.map(({ productId, variantId, quantity, unitPricePaise }) => [
        productId,
        variantId,
        quantity,
        unitPricePaise,
      ]),
      charges: [totals.shippingPaise, totals.taxPaise, totals.discountPaise, totals.payablePaise],
    }),
  );
}

function withoutRef(line) {
  const row = line.toObject?.() ?? line;
  const { variantRef: _inventoryReference, ...dto } = row;
  return dto;
}

function moneyDto(money) {
  return {
    merchandiseSubtotalPaise: money.merchandiseSubtotalPaise,
    shippingPaise: money.shippingPaise,
    taxPaise: money.taxPaise,
    discountPaise: money.discountPaise,
    payablePaise: money.payablePaise,
    currency: money.currency,
  };
}

const summary = (order) => ({
  id: order.publicId,
  orderNumber: order.orderNumber ?? null,
  placedAt: order.placedAt,
  orderState: order.orderState,
  paymentState: order.paymentState,
  fulfilmentState: order.fulfilmentState,
  refundState: order.refundState,
  paymentMethod: order.paymentMethod ?? null,
  amountPaidPaise: order.amountPaidPaise ?? 0,
  totals: moneyDto(order.totals),
  sandbox: order.sandbox,
});

function chargeConfirmationDto(order) {
  const confirmed = order.chargeConfirmation?.status === 'confirmed';
  const payablePaise = confirmed
    ? order.chargeConfirmation.payablePaise
    : (order.totals?.payablePaise ?? 0);
  const amountPaidPaise = order.amountPaidPaise ?? 0;
  return {
    status: order.chargeConfirmation?.status ?? 'pending',
    shippingPaise: order.chargeConfirmation?.shippingPaise ?? null,
    taxPaise: order.chargeConfirmation?.taxPaise ?? null,
    payablePaise: confirmed ? order.chargeConfirmation.payablePaise : null,
    note: order.chargeConfirmation?.note ?? null,
    confirmedAt: order.chargeConfirmation?.confirmedAt ?? null,
    confirmedBy: order.chargeConfirmation?.confirmedBy ?? null,
    amountPaidPaise,
    outstandingPaise: confirmed ? Math.max(0, payablePaise - amountPaidPaise) : null,
    chargesDetermined: confirmed,
  };
}

function paymentLedgerDto(entries = []) {
  return entries.map((entry) => ({
    id: entry.id,
    amountPaise: entry.amountPaise,
    method: entry.method,
    reference: entry.reference ?? null,
    receivedAt: entry.receivedAt,
    recordedAt: entry.recordedAt,
    recordedBy: entry.recordedBy,
    note: entry.note ?? null,
    source: entry.source ?? 'manual_external',
  }));
}

export function orderDetail(order, { guest = false, admin = false } = {}) {
  const charges = chargeConfirmationDto(order);
  const tracking = buildOrderTracking(order);
  const data = {
    ...summary(order),
    lines: order.lines.map(withoutRef),
    shipment: order.shipment ?? null,
    shippingConfirmation: order.shippingConfirmation ?? null,
    taxConfirmation: order.taxConfirmation ?? null,
    chargeConfirmation: charges,
    tracking,
    activity: publicOrderActivity(order),
    cancellationReason: order.cancellationReason ?? null,
    cancellationReasonCode: order.cancellationReasonCode ?? null,
    cancelledBy: order.cancelledBy ?? null,
    cancelledAt: order.cancelledAt ?? null,
    canCancel: admin ? canAdminCancel(order) : canCustomerCancel(order),
  };
  if (!guest) {
    data.contact = order.contact;
    data.deliveryAddress = order.deliveryAddress;
  }
  if (admin) {
    data.reservation = order.reservation;
    data.paymentProvider = order.paymentProvider ?? null;
    data.paymentReference = order.paymentReference ?? null;
    data.reconciliationRequired = order.reconciliationRequired;
    data.reconciliationReason = order.reconciliationReason ?? null;
    data.audit = order.audit;
    data.adminNotes = order.adminNotes ?? [];
    data.paymentLedger = paymentLedgerDto(order.paymentLedger ?? []);
    data.canFulfil = canFulfil(order);
  }
  return data;
}

function listPreview(order) {
  const lines = Array.isArray(order.lines) ? order.lines : [];
  const first = lines[0];
  const image = first?.image;
  return {
    pieceCount: lines.reduce((sum, line) => sum + (line.quantity || 0), 0),
    previewImage:
      image && typeof image.url === 'string'
        ? { url: image.url, alt: image.alt ?? null, role: image.role ?? null }
        : null,
    previewProductName: first?.productName ?? null,
  };
}

export async function findOrder(id, actor, { admin = false, session } = {}) {
  const order = await CommerceOrder.findOne({
    publicId: id,
    ...(admin ? {} : orderScope(actor)),
  }).session(session ?? null);
  if (!order) throw ApiError.notFound('Order not found');
  return order;
}

const listFields = {
  _id: 0,
  publicId: 1,
  orderNumber: 1,
  placedAt: 1,
  orderState: 1,
  paymentState: 1,
  fulfilmentState: 1,
  refundState: 1,
  paymentMethod: 1,
  amountPaidPaise: 1,
  totals: 1,
  sandbox: 1,
  'reservation.state': 1,
  reconciliationRequired: 1,
  'contact.fullName': 1,
  'deliveryAddress.city': 1,
  lines: 1,
  shipment: 1,
  cancellationReason: 1,
  cancellationReasonCode: 1,
  cancelledBy: 1,
  cancelledAt: 1,
  'chargeConfirmation.status': 1,
  'chargeConfirmation.payablePaise': 1,
};

const optionText = (value) =>
  typeof value === 'string' && value.trim() && value.length <= 100 ? value.trim() : null;

/** Customer history filters. Always combined with the caller's order scope. */
export function customerListMatch(scope, query = {}) {
  const match = { ...scope };
  if (query.view === 'in_progress') {
    match.orderState = 'confirmed';
    match.fulfilmentState = { $in: ['unfulfilled', 'processing', 'packed', 'shipped'] };
  } else if (query.view === 'delivered') {
    match.orderState = 'confirmed';
    match.fulfilmentState = 'delivered';
  } else if (query.view === 'cancelled') {
    match.orderState = 'cancelled';
  }
  if (query.placedFrom || query.placedTo) {
    match.placedAt = {};
    if (query.placedFrom) match.placedAt.$gte = new Date(query.placedFrom);
    if (query.placedTo) match.placedAt.$lte = new Date(query.placedTo);
  }
  const term = typeof query.q === 'string' ? query.q.trim() : '';
  if (term) {
    const safe = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    match.$or = [
      { orderNumber: { $regex: safe, $options: 'i' } },
      { 'lines.productName': { $regex: safe, $options: 'i' } },
    ];
  }
  return match;
}

function customerLine(line) {
  const row = line?.toObject?.() ?? line ?? {};
  const options = row.options && typeof row.options === 'object' ? row.options : {};
  const image =
    row.image && typeof row.image.url === 'string' && row.image.url
      ? { url: row.image.url, alt: typeof row.image.alt === 'string' ? row.image.alt : null }
      : null;
  return {
    productName: row.productName ?? null,
    slug: typeof row.slug === 'string' ? row.slug : null,
    quantity: row.quantity,
    unitPricePaise: row.unitPricePaise,
    lineSubtotalPaise: row.lineSubtotalPaise,
    finish: optionText(options.finish) ?? optionText(row.finish),
    size: optionText(options.size) ?? optionText(row.size),
    image,
  };
}

/** Customer order card. Omits admin notes, audit, and charge-confirmation notes. */
export function toCustomerListItem(order) {
  const chargesConfirmed = order.chargeConfirmation?.status === 'confirmed';
  return {
    ...summary(order),
    lines: (Array.isArray(order.lines) ? order.lines : []).map(customerLine),
    tracking: buildOrderTracking(order),
    cancellationReason: order.cancellationReason ?? null,
    cancelledBy: order.cancelledBy ?? null,
    cancelledAt: order.cancelledAt ?? null,
    chargesDetermined: chargesConfirmed,
    determinedPayablePaise: chargesConfirmed ? (order.chargeConfirmation.payablePaise ?? null) : null,
    canCancel: order.reservation ? canCustomerCancel(order) : false,
  };
}

function isPayLater(order) {
  return order.paymentMethod === 'pay_later' && order.sandbox === false;
}

function canCustomerCancel(order) {
  if (order.reconciliationRequired) return false;
  if (order.fulfilmentState !== 'unfulfilled') return false;
  if (isPayLater(order)) {
    return (
      order.orderState === 'confirmed' &&
      order.paymentState === 'pending' &&
      order.reservation.state === 'committed'
    );
  }
  return (
    ['awaiting_payment', 'expired'].includes(order.orderState) &&
    ['pending', 'failed'].includes(order.paymentState)
  );
}

const FULFILMENT_RANK = Object.freeze({
  unfulfilled: 0,
  processing: 1,
  packed: 2,
  shipped: 3,
  delivered: 4,
});

/**
 * Plans an authorized direct fulfilment change.
 * Forward jumps stamp only the selected stage. Backward moves require a correction reason
 * and clear later milestone timestamps so skipped or reversed stages are not invented.
 */
export function planDirectFulfilment(order, input) {
  const target = input?.target;
  const current = order?.fulfilmentState ?? 'unfulfilled';
  const currentRank = FULFILMENT_RANK[current];
  const targetRank = FULFILMENT_RANK[target];
  if (targetRank == null) {
    throw commerceConflict('Choose a fulfilment stage');
  }
  if (currentRank == null) throw commerceConflict('Order fulfilment state is not recognised');
  if (targetRank === currentRank) return { noop: true };

  const backward = targetRank < currentRank;
  const correctionReason = String(input.correctionReason ?? '').trim();
  if (backward && correctionReason.length < 8) {
    throw commerceConflict('A correction reason is required when moving an order to an earlier stage');
  }

  let carrierReference;
  let trackingReference;
  if (target === 'shipped') {
    carrierReference = String(input.carrierReference ?? order.shipment?.carrierReference ?? '').trim();
    trackingReference = String(
      input.trackingReference ?? order.shipment?.trackingReference ?? '',
    ).trim();
    if (!carrierReference || !trackingReference) {
      throw commerceConflict('Courier and tracking number are required to mark an order shipped');
    }
  }

  let trackingUrl = null;
  if (input.trackingUrl) {
    const url = String(input.trackingUrl).trim();
    if (!/^https:\/\/\S+$/i.test(url)) {
      throw commerceConflict('Tracking link must be an https URL');
    }
    trackingUrl = url;
  }

  let estimatedDeliveryAt = null;
  if (input.estimatedDeliveryAt) {
    const date = new Date(input.estimatedDeliveryAt);
    if (Number.isNaN(date.getTime())) throw commerceConflict('Estimated delivery date is invalid');
    estimatedDeliveryAt = date;
  }

  return {
    noop: false,
    backward,
    target,
    correctionReason: backward ? correctionReason : null,
    carrierReference,
    trackingReference,
    trackingUrl,
    estimatedDeliveryAt,
  };
}

function stampSelectedStage(order, plan, at) {
  if (!order.shipment) order.shipment = {};
  const shipment = order.shipment;
  if (plan.backward) {
    const rank = FULFILMENT_RANK[plan.target];
    if (rank < 4) order.set('shipment.deliveredAt', undefined);
    if (rank < 3) order.set('shipment.shippedAt', undefined);
    if (rank < 2) order.set('shipment.packedAt', undefined);
    if (rank < 1) order.set('shipment.preparedAt', undefined);
  }
  if (plan.target === 'processing' && !shipment.preparedAt) shipment.preparedAt = at;
  if (plan.target === 'packed' && !shipment.packedAt) shipment.packedAt = at;
  if (plan.target === 'shipped') {
    if (!shipment.shippedAt) shipment.shippedAt = at;
    shipment.carrierReference = plan.carrierReference;
    shipment.trackingReference = plan.trackingReference;
  }
  if (plan.target === 'delivered' && !shipment.deliveredAt) shipment.deliveredAt = at;
  if (plan.trackingUrl) shipment.trackingUrl = plan.trackingUrl;
  if (plan.estimatedDeliveryAt) shipment.estimatedDeliveryAt = plan.estimatedDeliveryAt;
  order.markModified('shipment');
}

function canFulfil(order) {
  if (
    order.orderState !== 'confirmed' ||
    order.reservation.state !== 'committed' ||
    order.refundState !== 'none' ||
    order.reconciliationRequired
  ) {
    return false;
  }
  if (isPayLater(order)) return order.paymentState === 'pending' || order.paymentState === 'paid';
  return order.paymentState === 'paid';
}

export function createOrders({
  now = Date.now,
  policy,
  config,
  mediaOrigins = [],
  demonstrationAvailability = false,
} = {}) {
  const cartOptions = { demonstrationAvailability };
  const payLater = () => payLaterPolicy(config);

  async function checkout(input) {
    return validateCartLines(input.lines, {
      includeSnapshots: true,
      displayAccess: 'public',
      mediaOrigins,
      ...cartOptions,
    });
  }

  function incompleteQuote(validation) {
    const { snapshots: _snapshots, ...result } = validation;
    return {
      ...result,
      lines: commerceLineDetails(result.lines),
      version: 1,
      status: validation.valid ? 'incomplete' : 'invalid',
      quoteId: null,
      expiresAt: null,
      totals: {
        merchandiseSubtotalPaise: validation.merchandiseSubtotalPaise,
        shippingPaise: null,
        taxPaise: null,
        discountPaise: null,
        payablePaise: null,
        currency: 'INR',
      },
      blockers: commercialBlockers(validation, { payLaterEnabled: Boolean(payLater()) }),
      paymentMethod: null,
    };
  }

  function ensureOption(input) {
    if (
      input.deliveryOptionId &&
      input.deliveryOptionId !== 'sandbox-delivery' &&
      input.deliveryOptionId !== 'pay-later-standard'
    ) {
      throw commerceConflict('The delivery option is unavailable');
    }
  }

  return {
    async validate(input) {
      const validation = await validateCartLines(input.lines, {
        displayAccess: 'public',
        mediaOrigins,
        ...cartOptions,
      });
      return { ...validation, lines: commerceLineDetails(validation.lines) };
    },

    async quote(input, actor) {
      const validation = await checkout(input);
      const sandboxRules = activeSandboxPolicy(policy);
      const payLaterRules = payLater();
      if (validation.demonstration || !validation.valid) return incompleteQuote(validation);
      if (!sandboxRules && !payLaterRules) return incompleteQuote(validation);
      ensureOption(input);
      const at = now();
      const rules = sandboxRules ?? payLaterRules;
      const sandbox = Boolean(sandboxRules);
      const guestToken = actor?.customerId ? undefined : sandbox ? newSecret() : undefined;
      if (!sandbox && !actor?.customerId) {
        throw new ApiError(401, 'UNAUTHENTICATED', 'Sign in to place a pay-later order');
      }
      const scope = actor?.customerId
        ? orderScope(actor)
        : { guestDigest: digestSecret(guestToken) };
      const totals = commerceTotals(validation.merchandiseSubtotalPaise, rules);
      const expiresAt = new Date(at + rules.quoteTtlMs);
      const paymentMethod = sandbox ? 'sandbox' : 'pay_later';
      const quote = await CheckoutQuote.create({
        publicId: newId(),
        ...scope,
        lines: validation.snapshots,
        contact: input.contact,
        deliveryAddress: input.deliveryAddress,
        totals,
        fingerprint: lineFingerprint(validation.snapshots, totals),
        expiresAt,
        sandbox,
        paymentMethod,
        shippingConfirmation: sandbox ? 'confirmed' : rules.shippingConfirmation,
        taxConfirmation: sandbox ? 'confirmed' : rules.taxConfirmation,
      });
      return {
        version: 1,
        status: 'payable',
        quoteId: quote.publicId,
        expiresAt,
        totals,
        guestToken,
        lines: commerceLineDetails(validation.lines),
        currency: 'INR',
        valid: true,
        blockers: [],
        sandbox,
        paymentMethod,
        shippingConfirmation: quote.shippingConfirmation,
        taxConfirmation: quote.taxConfirmation,
      };
    },

    async place({ quoteId }, actor, requestKey) {
      const sandboxRules = activeSandboxPolicy(policy);
      const payLaterRules = payLater();
      if (!sandboxRules && !payLaterRules) {
        throw commerceUnavailable('Commercial order and payment policies are unavailable');
      }
      const owner = orderScope(actor);
      const ownerKey = scopeKey(actor);
      return commerceTransaction(async (session) => {
        const existing = await CommerceOrder.findOne({ ownerKey, requestKey }).session(session);
        if (existing) {
          if (existing.quoteId !== quoteId)
            throw commerceConflict('Idempotency key already belongs to a different order request');
          return {
            id: existing.publicId,
            orderNumber: existing.orderNumber ?? null,
            placedAt: existing.placedAt,
            sandbox: existing.sandbox,
            orderState: existing.orderState,
            paymentState: existing.paymentState,
            paymentMethod: existing.paymentMethod ?? null,
          };
        }

        const lock = await mongoose.connection.db
          .collection(catalogueControlCollection)
          .updateOne({ _id: 'catalogue' }, { $inc: { revision: 1 } }, { session });
        if (lock.matchedCount !== 1)
          throw commerceUnavailable('Catalogue write storage is unavailable');

        const quote = await CheckoutQuote.findOne({
          publicId: quoteId,
          ...owner,
        }).session(session);
        if (!quote) throw ApiError.notFound('Quote not found');
        if (quote.consumedAt || quote.expiresAt.getTime() <= now())
          throw commerceConflict('Quote is expired or has already been used');

        const sandbox = quote.sandbox === true;
        const rules = sandbox ? sandboxRules : payLaterRules;
        if (!rules) throw commerceUnavailable('Commercial order and payment policies are unavailable');
        if (!sandbox && quote.paymentMethod !== 'pay_later') {
          throw commerceConflict('Quote payment method is not supported');
        }

        const lines = quote.lines.map(({ productId, variantId, quantity }) => ({
          productId,
          variantId,
          quantity,
        }));
        const current = await validateCartLines(lines, {
          session,
          includeSnapshots: true,
          mediaOrigins,
          ...cartOptions,
        });
        assertCommercialPurchase(current);
        const totals = commerceTotals(current.merchandiseSubtotalPaise, rules);
        if (!current.valid || lineFingerprint(current.snapshots, totals) !== quote.fingerprint) {
          throw commerceConflict('The quote changed. Request a new quote');
        }
        const at = new Date(now());
        if (at >= quote.expiresAt) throw commerceConflict('Quote expired during order validation');
        await reserveInventory(current.snapshots, at, session);
        if (now() >= quote.expiresAt.getTime())
          throw commerceConflict('Quote expired during inventory reservation');

        const orderNumber = sandbox ? undefined : await allocateOrderNumber(at, session);
        const reservationTtl = sandbox ? rules.reservationTtlMs : rules.quoteTtlMs;
        const order = new CommerceOrder({
          ...owner,
          publicId: newId(),
          ...(orderNumber ? { orderNumber } : {}),
          quoteId,
          ownerKey,
          requestKey,
          sandbox,
          paymentMethod: sandbox ? 'sandbox' : 'pay_later',
          amountPaidPaise: 0,
          shippingConfirmation: quote.shippingConfirmation ?? (sandbox ? 'confirmed' : 'pending_team'),
          taxConfirmation: quote.taxConfirmation ?? (sandbox ? 'confirmed' : 'pending_team'),
          chargeConfirmation: {
            status: 'pending',
            shippingPaise: 0,
            taxPaise: 0,
            payablePaise: totals.payablePaise,
          },
          paymentLedger: [],
          placedAt: at,
          lines: current.snapshots,
          contact: quote.contact.toObject(),
          deliveryAddress: quote.deliveryAddress.toObject(),
          totals,
          reservation: {
            id: newId(),
            expiresAt: new Date(at.getTime() + reservationTtl),
            changedAt: at,
          },
        });

        if (sandbox) {
          eventAudit(order, 'placed', actor.customerId ? 'customer' : 'guest', at);
        } else {
          await settleReservation(order, 'commit', at, session);
          order.orderState = 'confirmed';
          order.paymentState = 'pending';
          eventAudit(order, 'placed', 'customer', at);
          eventAudit(order, 'confirmed', 'system', at, 'pay_later');
        }

        await order.save({ session });
        quote.consumedAt = at;
        await quote.save({ session });
        return {
          id: order.publicId,
          orderNumber: order.orderNumber ?? null,
          placedAt: order.placedAt,
          sandbox: order.sandbox,
          orderState: order.orderState,
          paymentState: order.paymentState,
          paymentMethod: order.paymentMethod ?? null,
        };
      });
    },

    async list(query, actor, admin = false) {
      const scope = admin ? null : orderScope(actor);
      const match = admin ? {} : customerListMatch(scope, query);
      if (admin) {
        for (const field of [
          'orderState',
          'paymentState',
          'fulfilmentState',
          'reconciliationRequired',
          'paymentMethod',
          'sandbox',
        ]) {
          if (query[field] !== undefined) match[field] = query[field];
        }
        if (query.reservationState) match['reservation.state'] = query.reservationState;
        if (query.id) match.publicId = query.id;
        if (query.orderNumber) match.orderNumber = query.orderNumber;
        if (query.placedFrom || query.placedTo) {
          match.placedAt = {};
          if (query.placedFrom) match.placedAt.$gte = new Date(query.placedFrom);
          if (query.placedTo) match.placedAt.$lte = new Date(query.placedTo);
        }
        if (query.q) {
          const term = query.q.trim();
          match.$or = [
            { orderNumber: term },
            { publicId: term },
            { 'contact.email': term.toLowerCase() },
            { 'contact.mobile': term },
            { 'contact.fullName': { $regex: term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
          ];
        }
      }
      const sortDir = admin && query.sortDir === 'asc' ? 1 : -1;
      const [{ rows, meta }, accountTotal] = await Promise.all([
        pagedRows(
          CommerceOrder,
          [{ $match: match }, { $sort: { placedAt: sortDir, publicId: 1 } }, { $project: listFields }],
          null,
          query,
        ),
        admin ? Promise.resolve(null) : CommerceOrder.countDocuments(scope),
      ]);
      return {
        meta: admin ? meta : { ...meta, accountTotal },
        data: {
          items: rows.map((order) =>
            admin
              ? {
                  ...summary(order),
                  ...listPreview(order),
                  reconciliationRequired: order.reconciliationRequired,
                  reservationState: order.reservation?.state,
                  customerName: order.contact?.fullName ?? null,
                  deliveryCity: order.deliveryAddress?.city ?? null,
                }
              : toCustomerListItem(order),
          ),
        },
      };
    },

    async detail(id, actor, admin = false) {
      return orderDetail(await findOrder(id, actor, { admin }), {
        admin,
        guest: !admin && !actor.customerId,
      });
    },

    async stats() {
      const [totals] = await CommerceOrder.aggregate([
        {
          $facet: {
            byOrderState: [{ $group: { _id: '$orderState', count: { $sum: 1 } } }],
            byPaymentState: [{ $group: { _id: '$paymentState', count: { $sum: 1 } } }],
            byFulfilmentState: [{ $group: { _id: '$fulfilmentState', count: { $sum: 1 } } }],
            payLaterPending: [
              {
                $match: {
                  paymentMethod: 'pay_later',
                  paymentState: 'pending',
                  orderState: 'confirmed',
                },
              },
              { $count: 'count' },
            ],
            confirmedUnfulfilled: [
              {
                $match: { orderState: 'confirmed', fulfilmentState: 'unfulfilled' },
              },
              { $count: 'count' },
            ],
            // Only paid collections count as revenue — unpaid pay-later orders stay out.
            collectedRevenue: [
              { $match: { paymentState: 'paid', amountPaidPaise: { $gt: 0 } } },
              { $group: { _id: null, totalPaise: { $sum: '$amountPaidPaise' } } },
            ],
          },
        },
      ]);
      const mapCounts = (rows = []) =>
        Object.fromEntries(rows.filter((row) => row._id).map((row) => [row._id, row.count]));
      const orderState = mapCounts(totals?.byOrderState);
      const fulfilmentState = mapCounts(totals?.byFulfilmentState);
      return {
        orderState,
        paymentState: mapCounts(totals?.byPaymentState),
        fulfilmentState,
        totalOrders: Object.values(orderState).reduce((sum, n) => sum + n, 0),
        confirmedOrders: orderState.confirmed ?? 0,
        processingOrders: fulfilmentState.processing ?? 0,
        packedOrders: fulfilmentState.packed ?? 0,
        shippedOrders: fulfilmentState.shipped ?? 0,
        deliveredOrders: fulfilmentState.delivered ?? 0,
        cancelledOrders: orderState.cancelled ?? 0,
        payLaterPaymentPending: totals?.payLaterPending?.[0]?.count ?? 0,
        confirmedUnfulfilled: totals?.confirmedUnfulfilled?.[0]?.count ?? 0,
        collectedRevenuePaise: totals?.collectedRevenue?.[0]?.totalPaise ?? 0,
        // Online capture is not wired yet — never advertise it from the env flag alone.
        capabilities: {
          payLaterOrders: Boolean(payLater()),
          onlinePayments: false,
        },
      };
    },

    async expire() {
      requireSandbox(policy);
      const stale = await CommerceOrder.find({
        'reservation.state': 'held',
        'reservation.expiresAt': mongoose.trusted({ $lte: new Date(now()) }),
      })
        .select('publicId')
        .sort({ 'reservation.expiresAt': 1, publicId: 1 })
        .limit(50)
        .lean();
      let expired = 0;
      const failed = [];
      for (const { publicId } of stale) {
        try {
          const released = await commerceTransaction(async (session) => {
            const order = await findOrder(publicId, null, { admin: true, session });
            const at = new Date(now());
            if (order.reservation.state !== 'held' || order.reservation.expiresAt > at)
              return false;
            await settleReservation(order, 'release', at, session);
            if (order.orderState === 'awaiting_payment') order.orderState = 'expired';
            eventAudit(order, 'reservation-expired', 'expiry-worker', at);
            await order.save({ session });
            return true;
          });
          if (released) expired += 1;
        } catch {
          failed.push(publicId);
        }
      }
      return { examined: stale.length, expired, failed };
    },

    async cancel(
      id,
      actor,
      { admin = false, reason, reasonCode, customerVisibleReason, internalNote } = {},
    ) {
      const sandboxRules = activeSandboxPolicy(policy);
      const payLaterRules = payLater();
      if (!sandboxRules && !payLaterRules) {
        throw commerceUnavailable('Commercial order and payment policies are unavailable');
      }
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin, session });
        if (order.orderState !== 'cancelled') {
          const at = new Date(now());
          const previousStatus = `order:${order.orderState}|fulfilment:${order.fulfilmentState}`;
          if (order.sandbox) {
            if (
              !['awaiting_payment', 'expired'].includes(order.orderState) ||
              !['pending', 'failed'].includes(order.paymentState) ||
              order.fulfilmentState !== 'unfulfilled' ||
              order.reconciliationRequired
            )
              throw commerceConflict('Order cannot be cancelled in its current state');
            await settleReservation(order, 'release', at, session);
            order.orderState = 'cancelled';
            const visible =
              (customerVisibleReason || reason || '').trim().slice(0, 500) || undefined;
            if (visible) order.cancellationReason = visible;
            if (reasonCode) order.cancellationReasonCode = reasonCode;
            order.cancelledBy = admin ? 'admin' : 'customer';
            order.cancelledAt = at;
            eventAudit(order, 'cancelled', actor.auditId, at, order.cancellationReason, {
              previousStatus,
              nextStatus: 'order:cancelled',
              customerMessage: order.cancellationReason,
            });
          } else {
            const allowed = admin ? canAdminCancel(order) : canCustomerCancel(order);
            if (!allowed) throw commerceConflict('Order cannot be cancelled in its current state');
            const visible = (customerVisibleReason || reason || '').trim();
            if (!visible) throw commerceConflict('A cancellation reason is required');
            const code = reasonCode || (admin ? 'other' : undefined);
            if (admin && code === 'other' && visible.length < 8) {
              throw commerceConflict('A clearer cancellation reason is required');
            }
            await settleReservation(order, 'restore', at, session);
            order.orderState = 'cancelled';
            order.cancellationReason = visible.slice(0, 500);
            if (code) order.cancellationReasonCode = code;
            order.cancelledBy = admin ? 'admin' : 'customer';
            order.cancelledAt = at;
            if (admin && internalNote && String(internalNote).trim()) {
              order.adminNotes = [
                ...(order.adminNotes ?? []).slice(-39),
                {
                  body: String(internalNote).trim().slice(0, 2000),
                  actor: actor.auditId,
                  at,
                },
              ];
            }
            eventAudit(order, 'cancelled', actor.auditId, at, order.cancellationReason, {
              previousStatus,
              nextStatus: 'order:cancelled',
              customerMessage: order.cancellationReason,
            });
          }
          await order.save({ session });
        }
        return orderDetail(order, { guest: !admin && !actor.customerId, admin });
      });
    },

    async addNote(id, actor, body) {
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin: true, session });
        const at = new Date(now());
        order.adminNotes = [
          ...(order.adminNotes ?? []).slice(-39),
          { body, actor: actor.auditId, at },
        ];
        eventAudit(order, 'admin-note', actor.auditId, at);
        await order.save({ session });
        return orderDetail(order, { admin: true });
      });
    },

    /**
     * Confirms shipping/tax so the final payable amount is determined before collection.
     * Does not mark the order paid and does not create ledger entries.
     */
    async confirmCharges(id, actor, input) {
      if (!payLater()) {
        throw commerceUnavailable('Commercial order and payment policies are unavailable');
      }
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin: true, session });
        if (!isPayLater(order) || order.orderState !== 'confirmed') {
          throw commerceConflict('Charges can only be confirmed on confirmed pay-later orders');
        }
        if (order.chargeConfirmation?.status === 'confirmed' && (order.amountPaidPaise ?? 0) > 0) {
          throw commerceConflict('Charges cannot change after payments have been recorded');
        }
        const shippingPaise = Number(input.shippingPaise);
        const taxPaise = Number(input.taxPaise);
        if (!Number.isSafeInteger(shippingPaise) || shippingPaise < 0) {
          throw commerceConflict('shippingPaise must be a non-negative integer');
        }
        if (!Number.isSafeInteger(taxPaise) || taxPaise < 0) {
          throw commerceConflict('taxPaise must be a non-negative integer');
        }
        const merchandise = order.totals.merchandiseSubtotalPaise;
        const discount = order.totals.discountPaise ?? 0;
        const payablePaise = merchandise + shippingPaise + taxPaise - discount;
        if (!Number.isSafeInteger(payablePaise) || payablePaise < 0) {
          throw commerceConflict('Confirmed payable amount is invalid');
        }
        if ((order.amountPaidPaise ?? 0) > payablePaise) {
          throw commerceConflict('Confirmed payable amount is below already collected payments');
        }
        const at = new Date(now());
        order.chargeConfirmation = {
          status: 'confirmed',
          shippingPaise,
          taxPaise,
          payablePaise,
          note: input.note ? String(input.note).trim().slice(0, 500) : undefined,
          confirmedAt: at,
          confirmedBy: actor.auditId,
        };
        order.shippingConfirmation = 'confirmed';
        order.taxConfirmation = 'confirmed';
        eventAudit(order, 'charges-confirmed', actor.auditId, at, `payable=${payablePaise}`);
        await order.save({ session });
        return orderDetail(order, { admin: true });
      });
    },

    /**
     * Records an administrator-declared external payment (cash / bank / external UPI).
     * Not provider-verified. Idempotent via requestKey. Marks paid only when balance is cleared.
     */
    async recordManualPayment(id, actor, input) {
      if (!payLater()) {
        throw commerceUnavailable('Commercial order and payment policies are unavailable');
      }
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin: true, session });
        if (!isPayLater(order) || order.orderState !== 'confirmed') {
          throw commerceConflict('Manual payments apply only to confirmed pay-later orders');
        }
        if (order.chargeConfirmation?.status !== 'confirmed') {
          throw commerceConflict('Confirm final charges before recording payment');
        }
        if (order.paymentState === 'paid') {
          throw commerceConflict('Order is already fully paid');
        }
        const amountPaise = Number(input.amountPaise);
        if (!Number.isSafeInteger(amountPaise) || amountPaise < 1) {
          throw commerceConflict('amountPaise must be a positive integer');
        }
        const requestKey = String(input.requestKey || '').trim();
        if (!/^[A-Za-z0-9._:-]{8,128}$/.test(requestKey)) {
          throw commerceConflict('Supply an idempotency requestKey of 8–128 permitted characters');
        }
        const existing = (order.paymentLedger ?? []).find((entry) => entry.requestKey === requestKey);
        if (existing) {
          if (existing.amountPaise !== amountPaise || existing.method !== input.method) {
            throw commerceConflict('Idempotency key was already used with a different payment payload');
          }
          return orderDetail(order, { admin: true });
        }
        const payable = order.chargeConfirmation.payablePaise;
        const paid = order.amountPaidPaise ?? 0;
        const outstanding = payable - paid;
        if (amountPaise > outstanding) {
          throw commerceConflict('Payment exceeds outstanding balance');
        }
        const receivedAt = input.receivedAt ? new Date(input.receivedAt) : new Date(now());
        if (Number.isNaN(receivedAt.getTime()) || receivedAt.getTime() > now() + 60_000) {
          throw commerceConflict('receivedAt must be a valid past or current timestamp');
        }
        const at = new Date(now());
        const entry = {
          id: newId(),
          amountPaise,
          method: input.method,
          reference: input.reference ? String(input.reference).trim().slice(0, 120) : undefined,
          receivedAt,
          recordedAt: at,
          recordedBy: actor.auditId,
          note: input.note ? String(input.note).trim().slice(0, 500) : undefined,
          requestKey,
          source: 'manual_external',
        };
        order.paymentLedger = [...(order.paymentLedger ?? []), entry].slice(-40);
        order.amountPaidPaise = paid + amountPaise;
        if (order.amountPaidPaise === payable) {
          order.paymentState = 'paid';
          eventAudit(order, 'manual-payment-paid', actor.auditId, at, entry.id);
        } else {
          eventAudit(order, 'manual-payment-recorded', actor.auditId, at, entry.id);
        }
        await order.save({ session });
        return orderDetail(order, { admin: true });
      });
    },

    async requestRefund(id, actor, { admin = false } = {}) {
      requireSandbox(policy);
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin, session });
        if (order.refundState !== 'requested') {
          if (
            order.orderState !== 'confirmed' ||
            order.paymentState !== 'paid' ||
            order.fulfilmentState !== 'unfulfilled' ||
            order.reservation.state !== 'committed' ||
            order.reconciliationRequired
          )
            throw commerceConflict('Order is not eligible for a sandbox refund request');
          order.refundState = 'requested';
          eventAudit(order, 'refund-requested', actor.auditId, new Date(now()));
          await order.save({ session });
        }
        return orderDetail(order, { guest: !admin && !actor.customerId, admin });
      });
    },

    async fulfil(id, input, actor) {
      const sandboxRules = activeSandboxPolicy(policy);
      const payLaterRules = payLater();
      if (!sandboxRules && !payLaterRules) {
        throw commerceUnavailable('Commercial order and payment policies are unavailable');
      }
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin: true, session });
        if (!canFulfil(order)) throw commerceConflict('Order cannot be fulfilled');
        if (input.action === 'set') {
          const plan = planDirectFulfilment(order, input);
          if (plan.noop) return orderDetail(order, { admin: true });
          const at = new Date(now());
          const previousStatus = `fulfilment:${order.fulfilmentState}`;
          stampSelectedStage(order, plan, at);
          order.fulfilmentState = plan.target;
          const customerMessages = {
            processing: "We're preparing your order with care.",
            packed: 'Your pieces are packed and ready for dispatch.',
            shipped: 'Your order is on its way.',
            delivered: 'Your order has been delivered.',
          };
          eventAudit(
            order,
            plan.backward ? 'fulfilment-corrected' : `fulfilment-${plan.target}`,
            actor.auditId,
            at,
            plan.correctionReason ?? undefined,
            {
              previousStatus,
              nextStatus: `fulfilment:${plan.target}`,
              customerMessage: plan.backward ? undefined : customerMessages[plan.target],
            },
          );
          await order.save({ session });
          return orderDetail(order, { admin: true });
        }
        const next = {
          prepare: 'processing',
          pack: 'packed',
          ship: 'shipped',
          deliver: 'delivered',
        }[input.action];
        const prior = {
          prepare: 'unfulfilled',
          pack: 'processing',
          ship: 'packed',
          deliver: 'shipped',
        }[input.action];
        // Sandbox path historically shipped from processing (no packed). Accept both.
        const priorAlt =
          input.action === 'ship' && order.sandbox ? 'processing' : null;
        if (order.fulfilmentState === next) {
          if (
            input.action === 'ship' &&
            (order.shipment.carrierReference !== input.carrierReference ||
              order.shipment.trackingReference !== input.trackingReference)
          ) {
            throw commerceConflict('Shipment references are already fixed');
          }
          return orderDetail(order, { admin: true });
        }
        if (order.fulfilmentState !== prior && order.fulfilmentState !== priorAlt)
          throw commerceConflict('Invalid fulfilment transition');
        const at = new Date(now());
        const previousStatus = `fulfilment:${order.fulfilmentState}`;
        if (input.action === 'prepare') order.shipment = { preparedAt: at };
        if (input.action === 'pack') {
          order.shipment = order.shipment ?? {};
          order.shipment.packedAt = at;
        }
        if (input.action === 'ship')
          order.shipment.set({
            carrierReference: input.carrierReference,
            trackingReference: input.trackingReference,
            shippedAt: at,
          });
        if (input.action === 'deliver') order.shipment.deliveredAt = at;
        order.fulfilmentState = next;
        const customerMessages = {
          processing: "We're preparing your order with care.",
          packed: 'Your pieces are packed and ready for dispatch.',
          shipped: 'Your order is on its way.',
          delivered: 'Your order has been delivered.',
        };
        eventAudit(order, 'fulfilment-' + next, actor.auditId, at, undefined, {
          previousStatus,
          nextStatus: `fulfilment:${next}`,
          customerMessage: customerMessages[next],
        });
        await order.save({ session });
        return orderDetail(order, { admin: true });
      });
    },
  };
}

function canAdminCancel(order) {
  if (order.reconciliationRequired) return false;
  if (!['unfulfilled', 'processing'].includes(order.fulfilmentState)) return false;
  if (isPayLater(order)) {
    return order.orderState === 'confirmed' && ['pending', 'paid'].includes(order.paymentState);
  }
  return (
    ['awaiting_payment', 'expired'].includes(order.orderState) &&
    ['pending', 'failed'].includes(order.paymentState)
  );
}
