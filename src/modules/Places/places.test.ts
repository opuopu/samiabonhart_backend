import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cfg = vi.hoisted(() => ({ google_places_api_key: 'test-key' as string | undefined }));
vi.mock('../../config', () => ({ default: cfg }));

import { PlacesService } from './places.service';

const fetchMock = vi.fn();
const json = (body: unknown, ok = true) => ({ ok, json: async () => body });

beforeEach(() => {
  cfg.google_places_api_key = 'test-key';
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('PlacesService (Places API New)', () => {
  it('autocomplete posts to v1 and maps predictions', async () => {
    fetchMock.mockResolvedValue(
      json({ suggestions: [{ placePrediction: { placeId: 'p1', text: { text: 'Paris, France' } } }, { queryPrediction: {} }] }),
    );
    const r = await PlacesService.autocomplete('par', 'tok');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    expect(init.method).toBe('POST');
    expect(init.headers['X-Goog-Api-Key']).toBe('test-key');
    expect(JSON.parse(init.body)).toEqual({ input: 'par', sessionToken: 'tok', includedPrimaryTypes: ['(regions)'] });
    expect(r.predictions).toEqual([{ placeId: 'p1', description: 'Paris, France' }]);
    expect(r.sessionToken).toBe('tok');
    expect(r.fallback).toEqual({ description: 'par', placeId: null, useTyped: true });
  });

  it('autocomplete without key makes no call', async () => {
    cfg.google_places_api_key = undefined;
    const r = await PlacesService.autocomplete('x');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.predictions).toEqual([]);
    expect(r.fallback.useTyped).toBe(true);
  });

  it('autocomplete on Google error returns empty predictions without leaking', async () => {
    fetchMock.mockResolvedValue(json({ error: { message: 'API key secret-xyz invalid' } }, false));
    const r = await PlacesService.autocomplete('x');
    expect(r.predictions).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('secret');
    fetchMock.mockRejectedValue(new Error('boom'));
    expect((await PlacesService.autocomplete('x')).predictions).toEqual([]);
  });

  it('details uses GET with small field mask and old shape, rounded', async () => {
    fetchMock.mockResolvedValue(
      json({ displayName: { text: 'Paris' }, formattedAddress: 'Paris, France', location: { latitude: 48.85661, longitude: 2.35222 } }),
    );
    const r = await PlacesService.details('abc', 'tok');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://places.googleapis.com/v1/places/abc?sessionToken=tok');
    expect(init.headers['X-Goog-Api-Key']).toBe('test-key');
    expect(init.headers['X-Goog-FieldMask']).toBe('displayName,formattedAddress,location');
    expect(r).toEqual({ placeId: 'abc', name: 'Paris', address: 'Paris, France', lat: 48.86, lng: 2.35 });
  });

  it('details returns null with no key or on Google error', async () => {
    fetchMock.mockResolvedValue(json({ error: {} }, false));
    expect(await PlacesService.details('abc')).toBeNull();
    cfg.google_places_api_key = undefined;
    fetchMock.mockClear();
    expect(await PlacesService.details('abc')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
