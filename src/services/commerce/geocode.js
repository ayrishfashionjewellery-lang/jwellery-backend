import { ApiError } from '../../utils/ApiError.js';

/**
 * Delivery-address suggestions. Public OpenStreetMap geocoders are a light-use fallback only:
 * the OSM Foundation tile policy and Nominatim usage policy forbid heavy or bulk traffic, and
 * Photon asks operators not to depend on the public instance. This service is rate-limited,
 * sends one lookup per explicit customer action, and never stores the query. Set
 * GEOCODE_SEARCH_URL / GEOCODE_REVERSE_URL to a self-hosted endpoint before commercial volume.
 * No paid provider is configured.
 */
const PHOTON = 'https://photon.komoot.io';
const NOMINATIM = 'https://nominatim.openstreetmap.org';
const USER_AGENT = 'AyrishJewels/1.0 (delivery address lookup)';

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

export function createGeocoder({ fetchImpl = fetch, timeoutMs = 6000 } = {}) {
  const searchBase = endpoint('GEOCODE_SEARCH_URL', `${PHOTON}/api/`);
  const reverseBase = endpoint('GEOCODE_REVERSE_URL', `${PHOTON}/reverse`);

  async function withTimeout(task) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await task(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async search(query) {
      try {
        return await withTimeout(async (signal) => {
          const photonUrl = new URL(searchBase);
          photonUrl.searchParams.set('q', query);
          photonUrl.searchParams.set('limit', '6');
          photonUrl.searchParams.set('lang', 'en');
          const photon = await fetchJson(photonUrl, fetchImpl, signal).catch(() => null);
          const photonResults = (photon?.features ?? [])
            .filter((feature) => {
              const code = feature?.properties?.countrycode;
              return !code || code === 'IN';
            })
            .map(fromPhotonFeature)
            .filter(Boolean);
          if (photonResults.length) return photonResults;

          const nominatimUrl = new URL(`${NOMINATIM}/search`);
          nominatimUrl.searchParams.set('format', 'jsonv2');
          nominatimUrl.searchParams.set('q', query);
          nominatimUrl.searchParams.set('countrycodes', 'in');
          nominatimUrl.searchParams.set('limit', '5');
          nominatimUrl.searchParams.set('addressdetails', '1');
          const nominatim = await fetchJson(nominatimUrl, fetchImpl, signal);
          return (Array.isArray(nominatim) ? nominatim : []).map(fromNominatim).filter(Boolean);
        });
      } catch {
        throw ApiError.serviceUnavailable('Location search is unavailable');
      }
    },

    async reverse(latitude, longitude) {
      try {
        return await withTimeout(async (signal) => {
          const photonUrl = new URL(reverseBase);
          photonUrl.searchParams.set('lat', String(latitude));
          photonUrl.searchParams.set('lon', String(longitude));
          const photon = await fetchJson(photonUrl, fetchImpl, signal).catch(() => null);
          const photonResult = fromPhotonFeature(photon?.features?.[0]);
          if (photonResult) return photonResult;

          const nominatimUrl = new URL(`${NOMINATIM}/reverse`);
          nominatimUrl.searchParams.set('format', 'jsonv2');
          nominatimUrl.searchParams.set('lat', String(latitude));
          nominatimUrl.searchParams.set('lon', String(longitude));
          nominatimUrl.searchParams.set('addressdetails', '1');
          const nominatim = await fetchJson(nominatimUrl, fetchImpl, signal);
          return fromNominatim(nominatim);
        });
      } catch {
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
