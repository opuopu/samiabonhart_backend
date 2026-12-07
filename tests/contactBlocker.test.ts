import { describe, expect, it } from 'vitest';
import { checkContact } from '../src/lib/contactBlocker';

const blocked = [
  ['call 555 123 4567', 'phone'],
  ['my number is (555) 123-4567', 'phone'],
  ['+1 555.123.4567 thanks', 'phone'],
  ['5551234567', 'phone'],
  ['five five five one two three four five six seven', 'phone'],
  ['five 5 five 1 2 three four 5 six seven', 'phone'],
  ['reach me at jane@gmail.com', 'email'],
  ['jane (at) example (dot) com', 'email'],
  ['jane at example dot com', 'email'],
  ['visit https://example.com/me', 'url'],
  ['see www.mysite.io', 'url'],
  ['visit mysite dot com', 'url'],
  ['follow @jane_creates', 'handle'],
  ['dm @jane.photo', 'handle'],
  ['send it on Venmo', 'app'],
  ['I use CashApp', 'app'],
  ['zelle works', 'app'],
  ['add me on WhatsApp', 'app'],
  ['my insta is cool', 'app'],
  ['ping me on telegram', 'app'],
  ['wechat me', 'app'],
  ['pay with bitcoin', 'app'],
  ['text me later', 'off_app_phrase'],
  ['call me tonight', 'off_app_phrase'],
  ['dm me', 'off_app_phrase'],
  ['I can take cash, pay you cash', 'off_app_phrase'],
  ['lets do it outside the app', 'off_app_phrase'],
  ['TEXT   ME', 'off_app_phrase'],
];

const allowed = [
  'See you at 10:30 tomorrow',
  'I charge $1,200 for the shoot',
  'The package is $250 for 3 hours and 10 photos',
  'Booked for 12/05/2026',
  'Date: 2026-12-07 at 3pm',
  'I will be there at 4 pm, 2 people',
  'Can we do one hour, two outfits, three locations?',
  'I am on my way, running 5 min late',
  'Where exactly are you?',
  'The video will be 60 seconds, 1080 resolution',
  'Great, thanks! Looking forward to it.',
  'It is 25 minutes away, about 12 miles',
  'Please send the email confirmation through the app',
  'I will snap a few photos of the building',
  '',
];

describe('contactBlocker', () => {
  it.each(blocked)('blocks %s', (text, reason) => {
    const r = checkContact(text);
    expect(r.blocked).toBe(true);
    expect(r.reasons).toContain(reason);
  });

  it.each(allowed)('allows %s', (text) => {
    expect(checkContact(text)).toEqual({ blocked: false, reasons: [] });
  });

  it('handles null and undefined', () => {
    expect(checkContact(null).blocked).toBe(false);
    expect(checkContact(undefined).blocked).toBe(false);
  });

  it('reports several reasons at once', () => {
    const r = checkContact('text me at jane@gmail.com or 555 123 4567');
    expect(r.reasons).toEqual(expect.arrayContaining(['phone', 'email', 'off_app_phrase']));
  });
});
