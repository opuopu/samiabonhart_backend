/** Public address of this API, without a trailing slash. */
export function apiPublicUrl(): string {
  const { API_PUBLIC_URL, NODE_ENV, PORT } = process.env;
  const url = API_PUBLIC_URL || (NODE_ENV === 'production' ? 'https://api.getmakora.app' : `http://localhost:${PORT || 5000}`);
  return url.replace(/\/$/, '');
}
