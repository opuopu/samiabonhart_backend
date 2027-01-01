import { describe, expect, it } from 'vitest';
import { hideLinkToken } from '../src/lib/logUrl';

describe('hideLinkToken', () => {
  it('hides the token of client links and keeps the rest', () => {
    expect(hideLinkToken('/api/v1/public/studio/invoice/abc_123-x/pay?x=1')).toBe('/api/v1/public/studio/invoice/[hidden]/pay?x=1');
    expect(hideLinkToken('/api/v1/public/studio/contract/abc')).toBe('/api/v1/public/studio/contract/[hidden]');
    expect(hideLinkToken('/api/v1/public/studio/request/abc')).toBe('/api/v1/public/studio/request/[hidden]');
  });
  it('leaves other addresses alone', () => {
    expect(hideLinkToken('/api/v1/bookings/42')).toBe('/api/v1/bookings/42');
  });
});
