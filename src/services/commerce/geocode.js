import mongoose from 'mongoose';

import { ApiError } from '../../utils/ApiError.js';

/**
 * Delivery-address suggestions. No paid provider is configured.
 *
 * Public Photon (photon.komoot.io) may be used for a small amount of search. Public Nominatim
 * forbids autocomplete and bulk traffic (OSM Foundation usage policy: at most one request per
 * second for the whole application, and the search endpoint must not be used as a suggest
 * service). This module never sends a search to Nominatim. Nominatim is used only for one
 * reverse lookup when a pin the customer already chose is missing a city or a PIN, or when
 * Photon has no result at all.
 *
 * A per-process gap does not enforce that application-wide limit on Vercel, where each isolate
 * has its own memory. Public Nominatim is called only after `geocode_budget` grants a slot in
 * MongoDB (one request per second, 500 per UTC day, shared by every instance). If that store is
 * unavailable, Nominatim is skipped. Photon and manual entry still work.
 * Set GEOCODE_SEARCH_URL and GEOCODE_REVERSE_URL to a self-hosted endpoint before real volume.
 */
const PHOTON = 'https://photon.komoot.io';
const NOMINATIM = 'https://nominatim.openstreetmap.org';
const USER_AGENT = 'AyrishJewels/1.0 (+https://ayrishjewels.com)';
const PUBLIC_GAP_MS = 1000;
const PUBLIC_DAILY_CAP = 500;
const CACHE_MS = 10 * 60 * 1000;
const CACHE_LIMIT = 200;

const STATES = [
  'Andaman and Nicobar Islands',
  'Andhra Pradesh',
  'Arunachal Pradesh',
  'Assam',
  'Bihar',
  'Chandigarh',
  'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi',
  'Goa',
  'Gujarat',
  'Haryana',
  'Himachal Pradesh',
  'Jammu and Kashmir',
  'Jharkhand',
  'Karnataka',
  'Kerala',
  'Ladakh',
  'Lakshadweep',
  'Madhya Pradesh',
  'Maharashtra',
  'Manipur',
  'Meghalaya',
  'Mizoram',
  'Nagaland',
  'Odisha',
  'Puducherry',
  'Punjab',
  'Rajasthan',
  'Sikkim',
  'Tamil Nadu',
  'Telangana',
  'Tripura',
  'Uttar Pradesh',
  'Uttarakhand',
  'West Bengal',
];

export function matchIndianState(value) {
  if (!value || typeof value !== 'string') return '';
  const clean = value.toLowerCase().trim();
  return (
    STATES.find(
      (state) =>
        state.toLowerCase() === clean ||
        clean.includes(state.toLowerCase()) ||
        state.toLowerCase().includes(clean),
    ) ?? ''
  );
}

const ADMIN_AREA = /\b(district|dist\.?|mandal|tehsil|taluk|taluka|tahsil|sub-?division)\b/i;
const HOUSE_NUMBER = /^(?:\d|[A-Za-z]-?\d)/;
const PIN_KEYS = ['postcode', 'postalCode', 'postal_code', 'pinCode', 'pin', 'pincode'];
const MISSING_KEYS = ['house', 'street', 'area', 'city', 'state', 'pinCode'];

function pinOf(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return /^[1-9]\d{5}$/.test(digits) ? digits : '';
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A settlement name. Administrative labels are never treated as a city. */
export function settlementName(value) {
  const clean = text(value);
  if (!clean || ADMIN_AREA.test(clean)) return '';
  return clean;
}

function firstText(values, accept = (value) => value) {
  for (const value of values) {
    const accepted = accept(text(value));
    if (accepted) return accepted;
  }
  return '';
}

function houseNumber(...values) {
  return firstText(values, (value) =>
    value && value.length <= 32 && HOUSE_NUMBER.test(value) && !ADMIN_AREA.test(value) ? value : '',
  );
}

function locality(...values) {
  return firstText(values, (value) => (value && !ADMIN_AREA.test(value) ? value : ''));
}

/** postcode, postalCode, pin and the same aliases all become pinCode, or blank. */
export function pinFrom(record) {
  if (!record || typeof record !== 'object') return '';
  for (const key of PIN_KEYS) {
    const pin = pinOf(record[key]);
    if (pin) return pin;
  }
  return '';
}

export function needsAddressDetail(suggestion) {
  return !suggestion?.city || !suggestion?.pinCode;
}

export function suggestionFromParts(parts, latitude, longitude) {
  const district = text(parts.district);
  const street = text(parts.street);
  const landmark = text(parts.landmark);
  const city = settlementName(parts.city);
  const area = locality(parts.area);
  const state = matchIndianState(parts.state);
  const pinCode = pinOf(parts.pinCode);
  const house = houseNumber(parts.house);
  const formatted = [street || landmark, area, city, state].filter(Boolean).join(', ');
  const suggestion = {
    house,
    street,
    area: area === city ? '' : area,
    landmark: landmark === street || landmark === city ? '' : landmark,
    city,
    district,
    state,
    pinCode,
    country: 'IN',
    formattedAddress: pinCode ? `${formatted}${formatted ? ' — ' : ''}${pinCode}` : formatted,
    latitude,
    longitude,
  };
  suggestion.missing = MISSING_KEYS.filter((key) => !suggestion[key]);
  return suggestion;
}

export function mergeSuggestions(primary, extra) {
  if (!primary) return extra ?? null;
  if (!extra) return primary;
  return suggestionFromParts(
    {
      house: primary.house || extra.house,
      street: primary.street || extra.street,
      area: primary.area || extra.area,
      landmark: primary.landmark || extra.landmark,
      city: primary.city || extra.city,
      district: primary.district || extra.district,
      state: primary.state || extra.state,
      pinCode: primary.pinCode || extra.pinCode,
    },
    Number.isFinite(primary.latitude) ? primary.latitude : extra.latitude,
    Number.isFinite(primary.longitude) ? primary.longitude : extra.longitude,
  );
}

export function fromPhotonFeature(feature) {
  const properties = feature?.properties ?? {};
  const [longitude, latitude] = feature?.geometry?.coordinates ?? [];
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const street =
    text(properties.street) || (properties.osm_key === 'highway' ? text(properties.name) : '');
  const landmark =
    text(properties.name) && text(properties.name) !== street && properties.osm_key !== 'highway'
      ? text(properties.name)
      : '';
  const district =
    text(properties.county) || text(properties.state_district) || text(properties.district);
  return suggestionFromParts(
    {
      house: properties.housenumber,
      street,
      area: locality(properties.suburb, properties.locality, properties.neighbourhood),
      landmark,
      city: firstText([properties.city, properties.town, properties.village], settlementName),
      district,
      state: properties.state,
      pinCode: pinFrom(properties),
    },
    latitude,
    longitude,
  );
}

export function fromNominatim(entry) {
  const address = entry?.address ?? {};
  const latitude = Number(entry?.lat);
  const longitude = Number(entry?.lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  const district = text(address.county) || text(address.state_district);
  const suggestion = suggestionFromParts(
    {
      house: houseNumber(address.house_number, address.building),
      street: firstText([address.road, address.pedestrian, address.footway, address.path]),
      area: locality(
        address.suburb,
        address.neighbourhood,
        address.quarter,
        address.residential,
        address.city_district,
      ),
      landmark: firstText([address.amenity, address.shop, address.tourism]),
      city: firstText(
        [address.city, address.town, address.village, address.municipality],
        settlementName,
      ),
      district,
      state: address.state,
      pinCode: pinFrom(address),
    },
    latitude,
    longitude,
  );
  if (entry.display_name && !suggestion.formattedAddress) {
    suggestion.formattedAddress = text(entry.display_name);
  }
  return suggestion;
}

/**
 * One public Nominatim reverse for the whole deployment. Returns false when the shared
 * budget cannot be claimed, including when MongoDB is not connected.
 */
export async function claimNominatimSlot(db, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const cutoff = new Date(now.getTime() - PUBLIC_GAP_MS);
  const updated = await db.collection('geocode_budget').findOneAndUpdate(
    { _id: 'nominatim' },
    [
      {
        $set: {
          eligible: {
            $and: [
              { $lte: [{ $ifNull: ['$lastAt', new Date(0)] }, cutoff] },
              {
                $or: [
                  { $ne: [{ $ifNull: ['$day', ''] }, today] },
                  { $lt: [{ $ifNull: ['$count', 0] }, PUBLIC_DAILY_CAP] },
                ],
              },
            ],
          },
        },
      },
      {
        $set: {
          lastAt: { $cond: ['$eligible', now, { $ifNull: ['$lastAt', now] }] },
          day: { $cond: ['$eligible', today, { $ifNull: ['$day', today] }] },
          count: {
            $cond: [
              '$eligible',
              {
                $cond: [
                  { $eq: [{ $ifNull: ['$day', ''] }, today] },
                  { $add: [{ $ifNull: ['$count', 0] }, 1] },
                  1,
                ],
              },
              { $ifNull: ['$count', 0] },
            ],
          },
        },
      },
    ],
    { upsert: true, returnDocument: 'after' },
  );
  const document = updated?.value ?? updated;
  return document?.eligible === true;
}

async function sharedNominatimBudget() {
  try {
    if (mongoose.connection?.readyState !== 1 || !mongoose.connection.db) return false;
    return await claimNominatimSlot(mongoose.connection.db);
  } catch {
    return false;
  }
}

async function readJson(response) {
  if (!response?.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function fetchJson(url, fetchImpl, signal) {
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal,
  });
  return readJson(response);
}

function endpoint(envName, fallback) {
  const configured = process.env[envName];
  return configured && /^https:\/\//.test(configured) ? configured : fallback;
}

function publicHost(url) {
  const host = new URL(url).host;
  if (host === 'photon.komoot.io') return 'photon';
  if (host === 'nominatim.openstreetmap.org') return 'nominatim';
  return null;
}

function dayKey() {
  return new Date().toISOString().slice(0, 10);
}

export function createGeocoder({
  fetchImpl = fetch,
  timeoutMs = 6000,
  nominatimBudget = sharedNominatimBudget,
} = {}) {
  const searchBase = endpoint('GEOCODE_SEARCH_URL', `${PHOTON}/api/`);
  const reverseBase = endpoint('GEOCODE_REVERSE_URL', `${PHOTON}/reverse`);
  const lastPublicAt = new Map();
  const publicCount = new Map();
  const cache = new Map();

  function remember(key, value) {
    cache.set(key, { at: Date.now(), value });
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  }

  function recall(key) {
    const hit = cache.get(key);
    if (!hit) return undefined;
    if (Date.now() - hit.at > CACHE_MS) {
      cache.delete(key);
      return undefined;
    }
    return hit.value;
  }

  function allowPublic(url) {
    const host = publicHost(url);
    if (!host) return true;
    const now = Date.now();
    const countKey = `${host}:${dayKey()}`;
    if ((publicCount.get(countKey) ?? 0) >= PUBLIC_DAILY_CAP) return false;
    if (now - (lastPublicAt.get(host) ?? 0) < PUBLIC_GAP_MS) return false;
    lastPublicAt.set(host, now);
    publicCount.set(countKey, (publicCount.get(countKey) ?? 0) + 1);
    return true;
  }

  async function withTimeout(task) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await task(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async function photonSearch(query, signal) {
    const photonUrl = new URL(searchBase);
    photonUrl.searchParams.set('q', query);
    photonUrl.searchParams.set('limit', '6');
    photonUrl.searchParams.set('lang', 'en');
    if (!allowPublic(photonUrl)) {
      throw ApiError.serviceUnavailable('Location search is unavailable');
    }
    const photon = await fetchJson(photonUrl, fetchImpl, signal);
    return (photon?.features ?? [])
      .filter((feature) => {
        const code = feature?.properties?.countrycode;
        return !code || code === 'IN';
      })
      .map(fromPhotonFeature)
      .filter(Boolean);
  }

  return {
    async search(query) {
      const key = `search:${query.trim().toLowerCase()}`;
      const cached = recall(key);
      if (cached) return cached;
      try {
        const results = await withTimeout((signal) => photonSearch(query, signal));
        remember(key, results);
        return results;
      } catch (error) {
        if (error?.statusCode === 503 || error?.status === 503) throw error;
        throw ApiError.serviceUnavailable('Location search is unavailable');
      }
    },

    async reverse(latitude, longitude) {
      const key = `reverse:${Number(latitude).toFixed(5)}:${Number(longitude).toFixed(5)}`;
      const cached = recall(key);
      if (cached) return cached;
      try {
        return await withTimeout(async (signal) => {
          const photonUrl = new URL(reverseBase);
          photonUrl.searchParams.set('lat', String(latitude));
          photonUrl.searchParams.set('lon', String(longitude));
          let photonResult = null;
          if (allowPublic(photonUrl)) {
            const photon = await fetchJson(photonUrl, fetchImpl, signal).catch(() => null);
            photonResult = fromPhotonFeature(photon?.features?.[0]);
          }
          if (photonResult && !needsAddressDetail(photonResult)) {
            remember(key, photonResult);
            return photonResult;
          }

          const nominatimAllowed =
            (await nominatimBudget()) === true &&
            (() => {
              const nominatimUrl = new URL(`${NOMINATIM}/reverse`);
              nominatimUrl.searchParams.set('format', 'jsonv2');
              nominatimUrl.searchParams.set('lat', String(latitude));
              nominatimUrl.searchParams.set('lon', String(longitude));
              nominatimUrl.searchParams.set('addressdetails', '1');
              return allowPublic(nominatimUrl) ? nominatimUrl : null;
            })();
          if (!nominatimAllowed) {
            if (photonResult) {
              remember(key, photonResult);
              return photonResult;
            }
            throw ApiError.serviceUnavailable('Location lookup is unavailable');
          }
          const nominatim = await fetchJson(nominatimAllowed, fetchImpl, signal);
          const merged = mergeSuggestions(photonResult, fromNominatim(nominatim));
          if (merged) remember(key, merged);
          return merged;
        });
      } catch (error) {
        if (error?.statusCode === 503 || error?.status === 503) throw error;
        throw ApiError.serviceUnavailable('Location lookup is unavailable');
      }
    },
  };
}

const geocoder = createGeocoder();

export function searchPlaces(query) {
  return geocoder.search(query);
}

export function reversePlace(latitude, longitude) {
  return geocoder.reverse(latitude, longitude);
}
