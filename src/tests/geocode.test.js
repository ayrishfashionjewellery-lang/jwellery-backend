import { describe, expect, it, vi } from 'vitest';

import {
  createGeocoder,
  fromNominatim,
  fromPhotonFeature,
  matchIndianState,
} from '../services/commerce/geocode.js';

describe('delivery geocoding', () => {
  it('maps a Photon place onto Indian address fields', () => {
    expect(matchIndianState('maharashtra')).toBe('Maharashtra');
    const suggestion = fromPhotonFeature({
      geometry: { coordinates: [73.8567, 18.5204] },
      properties: {
        name: 'Shaniwar Wada',
        street: 'Shivaji Road',
        city: 'Pune',
        state: 'Maharashtra',
        postcode: '411030',
        countrycode: 'IN',
        osm_key: 'tourism',
      },
    });
    expect(suggestion).toMatchObject({
      street: 'Shivaji Road',
      landmark: 'Shaniwar Wada',
      city: 'Pune',
      state: 'Maharashtra',
      pinCode: '411030',
      latitude: 18.5204,
      longitude: 73.8567,
    });
  });

  it('falls back to Nominatim and then reports the lookup as unavailable', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('photon')) return { ok: false, json: async () => ({}) };
      return {
        ok: true,
        json: async () => ({
          lat: '12.97',
          lon: '77.59',
          display_name: 'Bengaluru',
          address: { city: 'Bengaluru', state: 'Karnataka', postcode: '560001', country: 'India' },
        }),
      };
    });
    const geocoder = createGeocoder({ fetchImpl });
    await expect(geocoder.reverse(12.97, 77.59)).resolves.toMatchObject({
      city: 'Bengaluru',
      state: 'Karnataka',
      pinCode: '560001',
    });
    expect(fromNominatim({ lat: 'nope', lon: '77' })).toBeNull();

    const offline = createGeocoder({
      fetchImpl: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    await expect(offline.search('Pune')).rejects.toMatchObject({ status: 503 });
  });
});
