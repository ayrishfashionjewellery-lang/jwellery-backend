import { describe, expect, it, vi } from 'vitest';

import {
  claimNominatimSlot,
  createGeocoder,
  fromNominatim,
  fromPhotonFeature,
  matchIndianState,
  mergeSuggestions,
  pinFrom,
  settlementName,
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

  it('searches Photon only and does not send suggest queries to Nominatim', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('nominatim')) throw new Error('nominatim search is not allowed');
      return { ok: true, json: async () => ({ features: [] }) };
    });
    const geocoder = createGeocoder({ fetchImpl });
    await expect(geocoder.search('Pune')).resolves.toEqual([]);
    await expect(geocoder.search('Pune')).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(geocoder.search('Nashik')).rejects.toMatchObject({ status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('falls back to Nominatim reverse and then reports the lookup as unavailable', async () => {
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
    const geocoder = createGeocoder({ fetchImpl, nominatimBudget: async () => true });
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

  it('does not treat a district, mandal or county as the city, and normalises PIN aliases', () => {
    expect(settlementName('Pune District')).toBe('');
    expect(settlementName('Haveli Mandal')).toBe('');
    expect(pinFrom({ postalCode: '411 005' })).toBe('411005');
    expect(pinFrom({ pin: '560001' })).toBe('560001');
    expect(pinFrom({ postcode: '011001' })).toBe('');

    const photon = fromPhotonFeature({
      geometry: { coordinates: [73.85, 18.52] },
      properties: {
        county: 'Pune District',
        district: 'Haveli',
        suburb: 'Shivajinagar',
        state: 'Maharashtra',
        postalCode: '411005',
        housenumber: '18',
        street: 'FC Road',
        osm_key: 'highway',
        name: 'FC Road',
      },
    });
    expect(photon).toMatchObject({
      city: '',
      district: 'Pune District',
      area: 'Shivajinagar',
      pinCode: '411005',
      house: '18',
      street: 'FC Road',
    });
    expect(photon.missing).toContain('city');

    const namedCity = fromPhotonFeature({
      geometry: { coordinates: [73.85, 18.52] },
      properties: { city: 'Pune', county: 'Pune', state: 'Maharashtra', postcode: '411001' },
    });
    expect(namedCity.city).toBe('Pune');
    expect(namedCity.district).toBe('Pune');

    const nominatim = fromNominatim({
      lat: '18.5',
      lon: '73.8',
      address: {
        state_district: 'Haveli',
        county: 'Pune',
        suburb: 'Shivajinagar',
        state: 'Maharashtra',
        postcode: '411005',
        road: 'FC Road',
        house_number: '12A',
        building: 'Phoenix Mall',
      },
    });
    expect(nominatim).toMatchObject({
      city: '',
      district: 'Pune',
      area: 'Shivajinagar',
      street: 'FC Road',
      house: '12A',
      pinCode: '411005',
    });
    expect(nominatim.landmark).not.toBe('Phoenix Mall');
  });

  it('fills a missing PIN from Nominatim without replacing a known city, and skips Nominatim when the shared budget is closed', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('photon')) {
        return {
          ok: true,
          json: async () => ({
            features: [
              {
                geometry: { coordinates: [73.85, 18.52] },
                properties: {
                  city: 'Pune',
                  street: 'FC Road',
                  state: 'Maharashtra',
                  countrycode: 'IN',
                },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          lat: '18.52',
          lon: '73.85',
          address: {
            state_district: 'Haveli',
            city: 'Pune',
            postcode: '411004',
            state: 'Maharashtra',
            road: 'Another Road',
          },
        }),
      };
    });
    const open = createGeocoder({ fetchImpl, nominatimBudget: async () => true });
    await expect(open.reverse(18.52, 73.85)).resolves.toMatchObject({
      city: 'Pune',
      street: 'FC Road',
      pinCode: '411004',
      district: 'Haveli',
    });
    expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('nominatim'))).toBe(true);
    expect(
      mergeSuggestions(
        { city: 'Pune', street: 'FC Road', pinCode: '' },
        { city: 'Haveli', pinCode: '411004' },
      ).city,
    ).toBe('Pune');

    const closedFetch = vi.fn(async (url) => {
      if (String(url).includes('nominatim')) throw new Error('nominatim must not be called');
      return {
        ok: true,
        json: async () => ({
          features: [
            {
              geometry: { coordinates: [73.85, 18.52] },
              properties: { county: 'Pune District', state: 'Maharashtra', countrycode: 'IN' },
            },
          ],
        }),
      };
    });
    const closed = createGeocoder({ fetchImpl: closedFetch, nominatimBudget: async () => false });
    await expect(closed.reverse(18.52, 73.85)).resolves.toMatchObject({
      city: '',
      district: 'Pune District',
      pinCode: '',
    });

    const blocked = createGeocoder({
      fetchImpl: vi.fn(async () => ({ ok: false, json: async () => ({}) })),
      nominatimBudget: async () => false,
    });
    await expect(blocked.reverse(18.52, 73.85)).rejects.toMatchObject({ status: 503 });
  });

  it('asks the shared budget before a public Nominatim reverse', async () => {
    const findOneAndUpdate = vi.fn(async () => ({ eligible: true }));
    await expect(claimNominatimSlot({ collection: () => ({ findOneAndUpdate }) })).resolves.toBe(
      true,
    );
    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'nominatim' },
      expect.any(Array),
      expect.objectContaining({ upsert: true }),
    );
    const collection = findOneAndUpdate.mock.calls[0][0];
    expect(collection).toEqual({ _id: 'nominatim' });
    await expect(
      claimNominatimSlot({
        collection: () => ({ findOneAndUpdate: async () => ({ eligible: false }) }),
      }),
    ).resolves.toBe(false);
  });
});
