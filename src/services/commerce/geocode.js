import { ApiError } from '../../utils/ApiError.js';

/**
 * Delivery-address suggestions. No paid provider is configured.
 *
 * Public Photon (photon.komoot.io) may be used for a small amount of search. Public Nominatim
 * forbids autocomplete and bulk traffic (OSM Foundation usage policy: at most one request per
 * second, and the search endpoint must not be used as a suggest service). This module therefore
 * never sends a search to Nominatim. Nominatim is used only for a single reverse lookup when
 * Photon has no result for a pin the customer already chose.
 *
 * Each server process keeps public calls to one per host per second and 500 per host per UTC day,
 * and caches identical lookups for ten minutes. That cap is per process, not a cluster-wide quota.
 * Set GEOCODE_SEARCH_URL and GEOCODE_REVERSE_URL to a self-hosted endpoint before real volume.
 * A failed lookup leaves manual address entry available.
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

function pinOf(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return /^[1-9]\d{5}$/.test(digits) ? digits : '';
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function suggestionFromParts(parts, latitude, longitude) {
  const street = text(parts.street);
  const area = text(parts.area);
  const landmark = text(parts.landmark);
  const city = text(parts.city);
  const state = matchIndianState(parts.state);
  const pinCode = pinOf(parts.pinCode);
  const formatted = [street || landmark, area, city, state].filter(Boolean).join(', ');
  return {
    house: text(parts.house),
    street,
    area,
    landmark,
    city,
    state,
    pinCode,
    country: 'IN',
    formattedAddress: pinCode ? `${formatted}${formatted ? ' — ' : ''}${pinCode}` : formatted,
    latitude,
    longitude,
  };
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
  return suggestionFromParts(
    {
      house: properties.housenumber,
      street,
      area: properties.district || properties.suburb || properties.locality,
      landmark,
      city: properties.city || properties.town || properties.county,
      state: properties.state,
      pinCode: properties.postcode,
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
  const suggestion = suggestionFromParts(
    {
      house: address.house_number || address.building,
      street: address.road || address.pedestrian || address.footway,
      area: address.suburb || address.neighbourhood || address.city_district,
      landmark: address.amenity || address.shop,
      city: address.city || address.town || address.village || address.state_district,
      state: address.state,
      pinCode: address.postcode,
    },
    latitude,
    longitude,
  );
  if (entry.display_name && !suggestion.formattedAddress) {
    suggestion.formattedAddress = text(entry.display_name);
  }
  return suggestion;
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

export function createGeocoder({ fetchImpl = fetch, timeoutMs = 6000 } = {}) {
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
          if (allowPublic(photonUrl)) {
            const photon = await fetchJson(photonUrl, fetchImpl, signal).catch(() => null);
            const photonResult = fromPhotonFeature(photon?.features?.[0]);
            if (photonResult) {
              remember(key, photonResult);
              return photonResult;
            }
          }

          const nominatimUrl = new URL(`${NOMINATIM}/reverse`);
          nominatimUrl.searchParams.set('format', 'jsonv2');
          nominatimUrl.searchParams.set('lat', String(latitude));
          nominatimUrl.searchParams.set('lon', String(longitude));
          nominatimUrl.searchParams.set('addressdetails', '1');
          if (!allowPublic(nominatimUrl)) {
            throw ApiError.serviceUnavailable('Location lookup is unavailable');
          }
          const nominatim = await fetchJson(nominatimUrl, fetchImpl, signal);
          const result = fromNominatim(nominatim);
          if (result) remember(key, result);
          return result;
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
