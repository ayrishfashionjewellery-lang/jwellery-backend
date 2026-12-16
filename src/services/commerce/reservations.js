import { Inventory } from '../../models/Inventory.js';
import { commerceConflict } from './storage.js';

const changes = {
  reserve: (quantity) => ({ availableStock: -quantity, reservedStock: quantity }),
  release: (quantity) => ({ availableStock: quantity, reservedStock: -quantity }),
  commit: (quantity) => ({ reservedStock: -quantity }),
  /** Undo a commit when a confirmed unpaid (pay-later) order is cancelled. */
  restore: (quantity) => ({ availableStock: quantity }),
};

function trackedLines(lines) {
  // confirm_on_order lines never debit or restore Inventory — availability is confirmed by ops.
  return lines.filter((line) => line.confirmOnOrder !== true);
}

async function moveInventory(lines, action, at, session) {
  // Consistent ordering reduces contention when transactions overlap on several variants.
  const ordered = [...trackedLines(lines)].sort((left, right) =>
    left.variantId < right.variantId ? -1 : Number(left.variantId > right.variantId),
  );
  for (const { quantity, variantRef } of ordered) {
    let filter;
    if (action === 'restore') {
      filter = {
        variantId: variantRef,
        availableStock: { $lte: Number.MAX_SAFE_INTEGER - quantity },
      };
    } else {
      const debit = action === 'reserve' ? 'availableStock' : 'reservedStock';
      filter = { variantId: variantRef, [debit]: { $gte: quantity } };
      if (action === 'reserve') filter.reservedStock = { $lte: Number.MAX_SAFE_INTEGER - quantity };
      if (action === 'release') filter.availableStock = { $lte: Number.MAX_SAFE_INTEGER - quantity };
    }
    const result = await Inventory.collection.updateOne(
      filter,
      {
        $inc: changes[action](quantity),
        $set: { updatedAt: at },
      },
      { session },
    );
    if (result.matchedCount !== 1) {
      throw commerceConflict(
        action === 'reserve'
          ? 'Stock changed. Request a new quote'
          : 'Reservation balance requires reconciliation',
      );
    }
  }
}

export function reserveInventory(lines, at, session) {
  return moveInventory(lines, 'reserve', at, session);
}

export async function settleReservation(order, action, at, session) {
  if (action === 'restore') {
    if (order.reservation.state !== 'committed') return false;
    await moveInventory(order.lines, 'restore', at, session);
    order.reservation.state = 'released';
    order.reservation.changedAt = at;
    return true;
  }
  if (order.reservation.state !== 'held') return false;
  if (action === 'commit' && order.reservation.expiresAt <= at) {
    throw commerceConflict('The stock reservation has expired');
  }
  await moveInventory(order.lines, action, at, session);
  order.reservation.state = action === 'commit' ? 'committed' : 'released';
  order.reservation.changedAt = at;
  return true;
}
