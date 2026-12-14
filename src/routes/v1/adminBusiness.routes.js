import { Router } from 'express';

import { validateRequest } from '../../middlewares/validateRequest.js';
import {
  listAccess,
  listBusinessAudit,
  requireBusinessPermission,
} from '../../services/admin/business/access.js';
import { businessStorage } from '../../services/admin/business/common.js';
import {
  addCustomerNote,
  changeCustomerStatus,
  getCustomer,
  listCustomers,
} from '../../services/admin/business/customers.js';
import {
  changePromotion,
  createPromotion,
  getPromotion,
  listPromotions,
  previewPromotion,
} from '../../services/admin/business/promotions.js';
import { ApiError } from '../../utils/ApiError.js';
import { sendSuccess } from '../../utils/response.js';
import {
  businessId,
  businessPage,
  customerNoteInput,
  customerQuery,
  customerStatusInput,
  discountCreate,
  discountPatch,
  discountPreview,
  discountQuery,
  discountStatus,
  revisionInput,
} from '../../validation/adminBusiness.js';
import { readInput, writeInput } from '../../validation/catalogue.js';

const params = { id: businessId };
const customersReady = async (_req, _res, next) => {
  await businessStorage();
  next();
};

function list(handler) {
  return async (req, res) => {
    const { data, meta } = await handler(res.locals.input.query);
    sendSuccess(req, res, data, { meta });
  };
}

function data(key, handler, status = 200) {
  return async (req, res) => {
    const value = await handler(res.locals.input, req.auth.user);
    sendSuccess(req, res, { [key]: value }, { status });
  };
}

export function mountAdminBusiness(parent, trusted, config) {
  const lifecycleEnabled = Boolean(config?.adm03?.customerLifecycleEnabled);
  const notesEnabled = Boolean(config?.adm03?.customerNotesEnabled);
  const policyGate = (enabled, message) => (_req, _res, next) => {
    if (!enabled) throw ApiError.serviceUnavailable(message);
    next();
  };

  const customers = Router();
  customers.use(requireBusinessPermission('customers:read'));
  customers.get(
    '/',
    customersReady,
    validateRequest(readInput({}, customerQuery)),
    list((query) => listCustomers(query, { lifecycleEnabled, notesEnabled })),
  );
  customers.get(
    '/:id',
    customersReady,
    validateRequest(readInput(params)),
    data('customer', ({ params }) => getCustomer(params.id, { notesEnabled })),
  );
  customers.patch(
    '/:id/status',
    trusted,
    requireBusinessPermission('customers:write'),
    policyGate(lifecycleEnabled, 'Customer account lifecycle changes require an approved policy'),
    validateRequest(writeInput(params, customerStatusInput)),
    data('customer', ({ params, body }, actor) => changeCustomerStatus(params.id, body, actor)),
  );
  customers.post(
    '/:id/notes',
    trusted,
    requireBusinessPermission('customers:write'),
    policyGate(notesEnabled, 'Customer note mutations require an approved privacy policy'),
    validateRequest(writeInput(params, customerNoteInput)),
    data('note', ({ params, body }, actor) => addCustomerNote(params.id, body, actor), 201),
  );

  const discounts = Router();
  discounts.use(requireBusinessPermission('discounts:read'));
  discounts.get('/', validateRequest(readInput({}, discountQuery)), list(listPromotions));
  discounts.get(
    '/:id',
    validateRequest(readInput(params)),
    data('discount', ({ params }) => getPromotion(params.id)),
  );
  const discountWrite = [trusted, requireBusinessPermission('discounts:write')];
  discounts.post(
    '/',
    discountWrite,
    validateRequest(writeInput({}, discountCreate)),
    data('discount', ({ body }, actor) => createPromotion(body, actor), 201),
  );
  for (const [method, path, operation, schema] of [
    ['patch', '/:id', 'updated', discountPatch],
    ['patch', '/:id/status', 'status_changed', discountStatus],
    ['delete', '/:id', 'archived', revisionInput],
  ]) {
    discounts[method](
      path,
      discountWrite,
      validateRequest(writeInput(params, schema)),
      data('discount', ({ params, body }, actor) =>
        changePromotion(params.id, body, operation, actor),
      ),
    );
  }
  discounts.post(
    '/:id/preview',
    trusted,
    validateRequest(writeInput(params, discountPreview)),
    data('preview', ({ params, body }) => previewPromotion(params.id, body)),
  );

  const access = Router();
  access.use(requireBusinessPermission('staff:read'));
  access.get('/', validateRequest(readInput({}, businessPage.strict())), list(listAccess));
  access.get(
    '/audit',
    customersReady,
    validateRequest(readInput({}, businessPage.strict())),
    list(listBusinessAudit),
  );
  const staffUnavailable = () => {
    throw ApiError.serviceUnavailable(
      'Staff changes and invitations require an approved identity and access policy',
    );
  };
  const staffWrite = [trusted, requireBusinessPermission('staff:write'), staffUnavailable];
  access.post('/invitations', staffWrite);
  access.post('/invitations/:id/resend', staffWrite);
  access.delete('/invitations/:id', staffWrite);
  access.patch('/staff/:id/role', staffWrite);
  access.patch('/staff/:id/status', staffWrite);
  parent.use('/customers', customers);
  parent.use('/discounts', discounts);
  parent.use('/access', access);
}
