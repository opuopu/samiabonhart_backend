import { randomUUID } from 'crypto';
import config from '../../config';

const BASE = 'https://places.googleapis.com/v1';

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
    const res = await fetch(`${BASE}/places:autocomplete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key },
      body: JSON.stringify({ input, sessionToken: token, includedPrimaryTypes: ['(regions)'] }),
    });
    if (!res.ok) return { sessionToken: token, predictions: [] as Prediction[], fallback };
    const body = (await res.json()) as {
      suggestions?: { placePrediction?: { placeId: string; text?: { text?: string } } }[];
    };
    const predictions: Prediction[] = (body.suggestions ?? []).flatMap((s) =>
      s.placePrediction ? [{ placeId: s.placePrediction.placeId, description: s.placePrediction.text?.text ?? '' }] : [],
    );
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
    const url = new URL(`${BASE}/places/${encodeURIComponent(placeId)}`);
    if (sessionToken) url.searchParams.set('sessionToken', sessionToken);
    const res = await fetch(url, {
      headers: { 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': 'displayName,formattedAddress,location' },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      displayName?: { text?: string };
      formattedAddress?: string;
      location?: { latitude: number; longitude: number };
    };
    const loc = body.location;
    if (!loc) return null;
    return {
      placeId,
      name: body.displayName?.text ?? '',
      address: body.formattedAddress ?? '',
      lat: round(loc.latitude),
      lng: round(loc.longitude),
    };
  } catch {
    return null;
  }
}

export const PlacesService = { autocomplete, details };
