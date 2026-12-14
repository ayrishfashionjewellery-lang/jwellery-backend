import { AdminBusinessEvent } from '../../../models/AdminBusiness.js';
import { User } from '../../../models/User.js';
import { adminUsername } from '../../auth/adminIdentity.js';
import { forbidden } from '../../../utils/authErrors.js';
import { paginationMeta } from '../../catalogue/shared.js';
import { businessQuery, sortWithId } from './common.js';

const read = (resources) => resources.map((resource) => resource + ':read');
const write = (resources) =>
  resources.flatMap((resource) => [resource + ':read', resource + ':write']);
const catalogue = ['products', 'categories', 'collections', 'media', 'inventory'];
const management = [...catalogue, 'orders', 'customers', 'discounts'];
const owner = ['dashboard:read', ...write([...management, 'settings', 'staff'])];
export const proposedRoleMatrix = Object.freeze({
  store_owner: Object.freeze(owner),
  store_manager: Object.freeze(['dashboard:read', ...write(management), 'settings:read']),
  catalogue_manager: Object.freeze(['dashboard:read', ...write(catalogue)]),
  order_manager: Object.freeze([
    ...read(['dashboard', 'inventory', 'customers']),
    ...write(['orders']),
  ]),
  customer_support: Object.freeze(read(['dashboard', 'customers', 'orders'])),
});

export function requireBusinessPermission(permission) {
  return (req, _res, next) => {
    const actor = req.auth?.user;
    // ADM-03 has one effective authority source: the existing server-resolved admin session.
    // A future staff identity must receive a separate approved policy before it can use these routes.
    if (actor?.role !== 'admin' || !actor.username || !owner.includes(permission))
      throw forbidden();
    next();
  };
}

export async function listAccess(paging) {
  const namespace = { role: 'admin', email: /^admin:/ };
  const [staff, total] = await Promise.all([
    User.find(namespace)
      .select('publicId fullName email status createdAt')
      .sort(sortWithId('createdAt', 'desc'))
      .skip((paging.page - 1) * paging.pageSize)
      .limit(paging.pageSize)
      .setOptions(businessQuery)
      .lean(),
    User.countDocuments(namespace).setOptions(businessQuery),
  ]);
  return {
    data: {
      roles: Object.keys(proposedRoleMatrix),
      roleMatrix: proposedRoleMatrix,
      staff: staff.map((row) => ({
        id: row.publicId,
        fullName: row.fullName,
        username: adminUsername(row.email),
        status: row.status,
        createdAt: row.createdAt,
        role: 'legacy_admin',
      })),
      invitations: null,
      capabilities: {
        staffDirectory: true,
        roleAssignment: false,
        accountChanges: false,
        invitations: false,
        customPermissions: false,
        proposedRolesActive: false,
      },
    },
    meta: { ...paginationMeta(paging, total), total },
  };
}

export async function listBusinessAudit(paging) {
  const [items, total] = await Promise.all([
    AdminBusinessEvent.find({})
      .select(
        'publicId action actorId resourceId domain createdAt changedFields previousStatus nextStatus',
      )
      .sort({ createdAt: -1, publicId: -1 })
      .skip((paging.page - 1) * paging.pageSize)
      .limit(paging.pageSize)
      .setOptions(businessQuery)
      .lean(),
    AdminBusinessEvent.countDocuments({}).setOptions(businessQuery),
  ]);
  return {
    data: {
      items: items.map(
        ({
          publicId,
          action,
          actorId,
          resourceId,
          domain,
          createdAt,
          changedFields,
          previousStatus,
          nextStatus,
        }) => ({
          id: publicId,
          action,
          actorId,
          resourceId,
          domain,
          createdAt,
          changedFields,
          previousStatus,
          nextStatus,
        }),
      ),
    },
    meta: { ...paginationMeta(paging, total), total },
  };
}
