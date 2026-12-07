import { randomUUID } from 'crypto';
import config from '../../config';

const BASE = 'https://maps.googleapis.com/maps/api/place';

/** Round to 2 decimals (about 1 km). Exact points are never stored or returned. */
const round = (n: number) => Math.round(n * 100) / 100;

type Prediction = { placeId: string; description: string };

/**
 * Autocomplete proxy. Key stays on the server. On any failure the app still gets the
 * "use what I typed" fallback so sign-up and search never block.
 */
async function autocomplete(input: string, sessionToken?: string) {
  const token = sessionToken ?? randomUUID();
  const fallback = { description: input, placeId: null, useTyped: true };
  const key = config.google_places_api_key;
  if (!key) return { sessionToken: token, predictions: [] as Prediction[], fallback };

  try {
    const url = new URL(`${BASE}/autocomplete/json`);
    url.search = new URLSearchParams({ input, key, sessiontoken: token, types: '(regions)' }).toString();
    const res = await fetch(url);
    const body = (await res.json()) as {
      status: string;
      predictions?: { place_id: string; description: string }[];
    };
    const ok = body.status === 'OK' || body.status === 'ZERO_RESULTS';
    const predictions = ok
      ? (body.predictions ?? []).map((p) => ({ placeId: p.place_id, description: p.description }))
      : [];
    return { sessionToken: token, predictions, fallback };
  } catch {
    return { sessionToken: token, predictions: [] as Prediction[], fallback };
  }
}

/** Place details: name and rounded coordinates only. Ends the session token. */
async function details(placeId: string, sessionToken?: string) {
  const key = config.google_places_api_key;
  if (!key) return null;
  try {
    const url = new URL(`${BASE}/details/json`);
    const params: Record<string, string> = {
      place_id: placeId,
      key,
      fields: 'name,formatted_address,geometry/location',
    };
    if (sessionToken) params.sessiontoken = sessionToken;
    url.search = new URLSearchParams(params).toString();
    const res = await fetch(url);
    const body = (await res.json()) as {
      status: string;
      result?: { name?: string; formatted_address?: string; geometry?: { location: { lat: number; lng: number } } };
    };
    const loc = body.result?.geometry?.location;
    if (body.status !== 'OK' || !loc) return null;
    return {
      placeId,
      name: body.result?.name ?? '',
      address: body.result?.formatted_address ?? '',
      lat: round(loc.lat),
      lng: round(loc.lng),
    };
  } catch {
    return null;
  }
}

export const PlacesService = { autocomplete, details };
