/**
 * Derived customer/admin order journey from persisted CommerceOrder fields.
 * Never fabricates timestamps or delivery estimates.
 */

export const TRACKING_STAGES = Object.freeze([
  { id: 'confirmed', label: 'Order Confirmed' },
  { id: 'processing', label: 'Processing' },
  { id: 'packed', label: 'Packed' },
  { id: 'shipped', label: 'Shipped' },
  { id: 'delivered', label: 'Delivered' },
]);

const STATUS_MESSAGES = Object.freeze({
  confirmed: 'Your order has been successfully placed.',
  processing: "We're preparing your order with care.",
  packed: 'Your pieces are packed and ready for dispatch.',
  shipped: 'Your order is on its way.',
  delivered: 'Your order has been delivered.',
  cancelled: 'Your order has been cancelled.',
  awaiting_payment: 'Your order is awaiting payment.',
  expired: 'This order reservation has expired.',
});

const FULFILMENT_RANK = Object.freeze({
  unfulfilled: 0,
  processing: 1,
  packed: 2,
  shipped: 3,
  delivered: 4,
});

const PUBLIC_AUDIT_EVENTS = new Set([
  'placed',
  'confirmed',
  'cancelled',
  'fulfilment-processing',
  'fulfilment-packed',
  'fulfilment-shipped',
  'fulfilment-delivered',
  'fulfilment-corrected',
]);

const PUBLIC_ACTIVITY_LABELS = Object.freeze({
  placed: 'Order placed',
  confirmed: 'Order confirmed',
  cancelled: 'Order cancelled',
  'fulfilment-processing': 'Processing started',
  'fulfilment-packed': 'Order packed',
  'fulfilment-shipped': 'Order shipped',
  'fulfilment-delivered': 'Order delivered',
  'fulfilment-corrected': 'Status corrected',
});

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function stageTimestamp(order, stageId) {
  const shipment = order.shipment ?? {};
  switch (stageId) {
    case 'confirmed':
      return iso(order.placedAt);
    case 'processing':
      return iso(shipment.preparedAt);
    case 'packed':
      return iso(shipment.packedAt);
    case 'shipped':
      return iso(shipment.shippedAt);
    case 'delivered':
      return iso(shipment.deliveredAt);
    default:
      return null;
  }
}

function currentJourneyStageId(order) {
  if (order.orderState === 'cancelled') return 'cancelled';
  if (order.orderState === 'expired') return 'expired';
  if (order.orderState === 'awaiting_payment') return 'awaiting_payment';
  const fulfilment = order.fulfilmentState ?? 'unfulfilled';
  if (fulfilment === 'unfulfilled') return 'confirmed';
  return fulfilment;
}

/**
 * Builds the five-stage tracking timeline plus status copy from persisted state.
 */
export function buildOrderTracking(order) {
  const cancelled = order.orderState === 'cancelled';
  const currentId = currentJourneyStageId(order);
  const fulfilmentRank = FULFILMENT_RANK[order.fulfilmentState] ?? 0;

  const stages = TRACKING_STAGES.map((stage, index) => {
    const at = stageTimestamp(order, stage.id);
    let state = 'upcoming';

    if (cancelled) {
      // Preserve completed stages; hide the rest as not applicable.
      const completedByFulfilment =
        stage.id === 'confirmed'
          ? true
          : fulfilmentRank >= (FULFILMENT_RANK[stage.id] ?? 99);
      const completedByTimestamp = Boolean(at);
      if (completedByFulfilment || completedByTimestamp || stage.id === 'confirmed') {
        state = 'completed';
      } else {
        state = 'skipped';
      }
    } else if (stage.id === currentId) {
      state = 'current';
    } else if (stage.id === 'confirmed') {
      state = ['confirmed', 'processing', 'packed', 'shipped', 'delivered'].includes(currentId)
        ? 'completed'
        : currentId === 'awaiting_payment'
          ? 'current'
          : 'upcoming';
    } else {
      const stageRank = FULFILMENT_RANK[stage.id] ?? 0;
      if (fulfilmentRank > stageRank || (fulfilmentRank === stageRank && stage.id !== currentId)) {
        state = 'completed';
      } else if (fulfilmentRank === stageRank) {
        state = 'current';
      }
    }

    return {
      id: stage.id,
      label: stage.label,
      state,
      at: state === 'skipped' ? null : at,
    };
  }).filter((stage) => !(cancelled && stage.state === 'skipped'));

  // When cancelled before any fulfilment progress, keep Confirmed completed only.
  if (cancelled && stages.length === 0) {
    stages.push({
      id: 'confirmed',
      label: 'Order Confirmed',
      state: 'completed',
      at: iso(order.placedAt),
    });
  }

  const statusMessage =
    STATUS_MESSAGES[currentId] ??
    (cancelled ? STATUS_MESSAGES.cancelled : STATUS_MESSAGES.confirmed);

  return {
    stages,
    currentStageId: currentId,
    statusMessage,
    cancelled: cancelled
      ? {
          at: iso(order.cancelledAt),
          by: order.cancelledBy ?? null,
          reason: order.cancellationReason ?? null,
          reasonCode: order.cancellationReasonCode ?? null,
        }
      : null,
  };
}

/** Customer-safe activity feed — no admin notes, ledger, or actor identifiers. */
export function publicOrderActivity(order) {
  const entries = Array.isArray(order.audit) ? order.audit : [];
  return entries
    .filter((entry) => entry && PUBLIC_AUDIT_EVENTS.has(entry.event))
    .map((entry) => ({
      event: entry.event,
      label: PUBLIC_ACTIVITY_LABELS[entry.event] ?? entry.event,
      at: iso(entry.at),
      message: entry.customerMessage ?? (entry.event === 'cancelled' ? entry.note : null) ?? null,
      previousStatus: entry.previousStatus ?? null,
      nextStatus: entry.nextStatus ?? null,
    }));
}

export function statusMessageFor(order) {
  return buildOrderTracking(order).statusMessage;
}
