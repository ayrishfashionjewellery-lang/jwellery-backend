import mongoose from 'mongoose';

import { ApiError } from '../../utils/ApiError.js';
import { catalogueControlCollection, catalogueTransaction } from '../catalogue/writeStorage.js';
import { QUERY_MS } from '../catalogue/shared.js';
import { cloudinaryReady } from './cloudinary.js';

const settingsId = 'store-settings';
const settingsStore = () => mongoose.connection.db.collection(catalogueControlCollection);
const defaultDisplayName = 'AYRA — Artificial Jewellery';

function generalResponse(row) {
  return {
    revision: row?.revision ?? 0,
    displayName: row?.displayName ?? defaultDisplayName,
    timezone: row?.timezone ?? null,
    market: 'IN',
    currency: 'INR',
    updatedAt: row?.updatedAt ?? null,
  };
}

export async function getStoreSettings(config) {
  const row = await settingsStore().findOne({ _id: settingsId }, { timeoutMS: QUERY_MS });
  return {
    general: generalResponse(row),
    readiness: {
      payments: 'pending',
      shipping: 'pending',
      taxes: 'pending',
      checkout: 'disabled',
      notifications: 'pending',
      security: 'available',
      policies: 'pending',
      cloudinaryUploads: cloudinaryReady(config.cloudinary, config.catalogue.mediaOrigins)
        ? 'configured'
        : 'unavailable',
    },
    commercialPurchasingEnabled: false,
    codEnabled: false,
    guestCheckoutPreference: true,
  };
}

export async function updateGeneralSettings({ expectedRevision, ...updates }, actorId) {
  return catalogueTransaction(async (session) => {
    const storage = settingsStore();
    const current = await storage.findOne({ _id: settingsId }, { session, timeoutMS: QUERY_MS });
    if ((current?.revision ?? 0) !== expectedRevision) {
      throw new ApiError(
        409,
        'SETTINGS_CONFLICT',
        'Settings changed. Reload the current revision and retry',
      );
    }
    const changed = Object.keys(updates).filter((key) => (current?.[key] ?? null) !== updates[key]);
    if (!changed.length) return generalResponse(current);

    const updatedAt = new Date();
    const next = {
      ...current,
      ...updates,
      revision: expectedRevision + 1,
      updatedAt,
      _id: settingsId,
    };
    await storage.replaceOne({ _id: settingsId }, next, { upsert: true, session });
    await storage.insertOne(
      {
        _id: settingsId + '-audit-' + next.revision,
        revision: next.revision,
        changed,
        actorId,
        updatedAt,
      },
      { session },
    );
    return generalResponse(next);
  });
}
