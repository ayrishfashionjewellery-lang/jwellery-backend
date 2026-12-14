import mongoose from 'mongoose';

import { AdminBusinessEvent } from '../../../models/AdminBusiness.js';
import { AuthSession } from '../../../models/AuthSession.js';
import { CommerceOrder } from '../../../models/CommerceOrder.js';
import { User } from '../../../models/User.js';
import { ApiError } from '../../../utils/ApiError.js';
import { paginationMeta } from '../../catalogue/shared.js';
import {
  businessConflict,
  businessQuery,
  businessStorage,
  businessTransaction,
  escapePrefix,
  recordBusinessEvent,
  sortWithId,
} from './common.js';

const customerProjection = 'publicId fullName email mobile status createdAt emailVerifiedAt';
const customerRole = { role: 'customer' };
const day = 86400000;
const noteAction = 'customer.note_created';

function customerDTO(row) {
  return {
    id: row.publicId,
    fullName: row.fullName,
    email: row.email,
    emailVerified: Boolean(row.emailVerifiedAt),
    emailVerifiedAt: row.emailVerifiedAt ?? null,
    phone: row.mobile ?? null,
    phoneVerified: null,
    status: row.status,
    registeredAt: row.createdAt,
    ordersCount: null,
    totalSpentPaise: null,
    lastOrderAt: null,
  };
}

function customerFilter({ q, status, registeredWindow, registeredFrom, registeredTo }, now) {
  const filter = { ...customerRole };
  if (status !== 'all') filter.status = status;
  if (registeredWindow !== 'all')
    filter.createdAt = mongoose.trusted({
      $gte: new Date(now - parseInt(registeredWindow, 10) * day),
    });
  if (registeredFrom || registeredTo)
    filter.createdAt = mongoose.trusted({
      ...(registeredFrom ? { $gte: new Date(registeredFrom) } : {}),
      ...(registeredTo ? { $lt: new Date(registeredTo) } : {}),
    });
  if (q) {
    const prefix = escapePrefix(q);
    filter.$or = [{ email: prefix }, { fullName: prefix }];
    if (/^[+\d()\s-]+$/.test(q) && /\d/.test(q)) {
      const digits = q.replace(/\D/g, '');
      const phone = q.startsWith('+') || digits.length > 10 ? '+' + digits : '+91' + digits;
      filter.$or.push({ mobile: escapePrefix(phone) });
    }
  }
  return filter;
}

async function findCustomer(publicId, session = null) {
  const row = await User.findOne({ ...customerRole, publicId })
    .select(customerProjection)
    .session(session)
    .setOptions(businessQuery)
    .lean();
  if (!row) throw ApiError.notFound('Customer was not found');
  return row;
}

export async function listCustomers(
  query,
  { lifecycleEnabled = false, notesEnabled = false } = {},
) {
  const now = Date.now();
  const filter = customerFilter(query, now);
  const sort = sortWithId(
    query.sortBy === 'registeredAt' ? 'createdAt' : 'fullName',
    query.sortDir,
  );
  const count = (criteria) => User.countDocuments(criteria).setOptions(businessQuery);
  const [rows, total, totalCustomers, newCustomers30d, activeCustomers] = await Promise.all([
    User.find(filter)
      .select(customerProjection)
      .sort(sort)
      .skip((query.page - 1) * query.pageSize)
      .limit(query.pageSize)
      .setOptions(businessQuery)
      .lean(),
    Object.keys(filter).length === 1 ? null : count(filter),
    count(customerRole),
    count({ ...customerRole, createdAt: mongoose.trusted({ $gte: new Date(now - 30 * day) }) }),
    count({ ...customerRole, status: 'active' }),
  ]);
  const meta = paginationMeta(query, total ?? totalCustomers);
  return {
    data: {
      items: rows.map(customerDTO),
      summary: { totalCustomers, newCustomers30d, activeCustomers, returningCustomers: null },
      capabilities: {
        lifecycleSupported: Boolean(lifecycleEnabled),
        notesSupported: Boolean(notesEnabled),
        addressesSupported: false,
        liveCommerceMetrics: false,
      },
    },
    meta: { ...meta, total: meta.totalItems },
  };
}

function noteDTO(note) {
  return { id: note.publicId, body: note.note, authorId: note.actorId, createdAt: note.createdAt };
}

export async function getCustomer(publicId, { notesEnabled = false } = {}) {
  const row = await findCustomer(publicId);
  const [orders, notes] = await Promise.all([
    CommerceOrder.find({ customerId: row._id })
      .select(
        'publicId placedAt orderState fulfilmentState paymentState totals.payablePaise sandbox',
      )
      .sort({ placedAt: -1, publicId: 1 })
      .limit(20)
      .setOptions(businessQuery)
      .lean(),
    notesEnabled
      ? AdminBusinessEvent.find({ domain: 'customers', resourceId: publicId, action: noteAction })
          .select('publicId actorId createdAt +note')
          .sort({ createdAt: -1, publicId: -1 })
          .limit(20)
          .setOptions(businessQuery)
          .lean()
      : Promise.resolve([]),
  ]);
  const authorIds = notesEnabled ? Array.from(new Set(notes.map((note) => note.actorId))) : [];
  const authors = authorIds.length
    ? await User.find({ role: 'admin', publicId: mongoose.trusted({ $in: authorIds }) })
        .select('publicId fullName')
        .setOptions(businessQuery)
        .lean()
    : [];
  const names = new Map(authors.map((author) => [author.publicId, author.fullName]));
  return {
    ...customerDTO(row),
    orders: orders.map((order) => ({
      publicId: order.publicId,
      orderNumber: null,
      placedAt: order.placedAt,
      orderState: order.orderState,
      fulfilmentState: order.fulfilmentState,
      paymentState: order.paymentState,
      totalPaise: order.totals?.payablePaise ?? null,
      sandbox: order.sandbox === true,
    })),
    addresses: null,
    notes: notesEnabled
      ? notes.map((note) => ({ ...noteDTO(note), authorName: names.get(note.actorId) ?? null }))
      : null,
  };
}

export async function changeCustomerStatus(publicId, input, actor) {
  await businessStorage();
  return businessTransaction(async (session) => {
    const current = await findCustomer(publicId, session);
    if (input.expectedStatus && input.expectedStatus !== current.status)
      throw businessConflict(
        'Customer status changed. Refresh and retry',
        'CUSTOMER_STATUS_CONFLICT',
      );
    if (current.status === input.status) return customerDTO(current);
    if (current.status === 'suspended')
      throw businessConflict(
        'Suspended accounts require manual review',
        'CUSTOMER_STATUS_CONFLICT',
      );

    const changed = await User.findOneAndUpdate(
      { _id: current._id, ...customerRole, status: current.status },
      { $set: { status: input.status }, $inc: { authVersion: 1 } },
      { returnDocument: 'after', session },
    )
      .select(customerProjection)
      .lean();
    if (!changed)
      throw businessConflict(
        'Customer status changed. Refresh and retry',
        'CUSTOMER_STATUS_CONFLICT',
      );
    await AuthSession.deleteMany({ userId: current._id, role: 'customer' }, { session });
    await recordBusinessEvent(session, actor.id, {
      domain: 'customers',
      action: 'customer.status_changed',
      resourceId: publicId,
      previousStatus: current.status,
      nextStatus: changed.status,
      changedFields: ['status'],
    });
    return customerDTO(changed);
  });
}

export async function addCustomerNote(publicId, { body }, actor) {
  await businessStorage();
  return businessTransaction(async (session) => {
    await findCustomer(publicId, session);
    const created = await recordBusinessEvent(session, actor.id, {
      domain: 'customers',
      action: noteAction,
      resourceId: publicId,
      changedFields: ['notes'],
      note: body,
    });
    return { ...noteDTO(created), authorName: actor.fullName };
  });
}
