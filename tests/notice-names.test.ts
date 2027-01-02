import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  db: {
    user: { findUnique: vi.fn() },
    notification: { create: vi.fn() },
    booking: { findUnique: vi.fn() },
  },
}));
vi.mock('../src/lib/prisma', () => ({ prisma: h.db }));
vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn() }));
vi.mock('../src/realtime/io', () => ({ emitToRoom: vi.fn(), userRoom: (id: string) => id }));

import { shortName, withName } from '../src/lib/noticeNames';
import { notify } from '../src/lib/notify';

const BOOKING = {
  clientId: 'ana',
  client: { displayName: 'Ana Ruiz' },
  creator: { userId: 'maya', displayName: 'Maya Torres' },
};
const text = async (userId: string, type: string, title: string, body: string, payload: object = { bookingId: 'b1' }) => {
  await notify(userId, type, { ...payload }, { title, body });
  const { payload: p } = h.db.notification.create.mock.calls.at(-1)![0].data;
  return [p.title, p.body];
};

beforeEach(() => {
  vi.clearAllMocks();
  h.db.user.findUnique.mockResolvedValue({ email: 'a@b.co', notificationPrefs: {}, devices: [] });
  h.db.notification.create.mockImplementation(async ({ data }: any) => data);
  h.db.booking.findUnique.mockResolvedValue(BOOKING);
});

describe('names in booking notices', () => {
  it('tells the client what the creator did', async () => {
    expect(await text('ana', 'booking.accepted', 'Booking accepted', 'Your creator accepted and arrives in about 30 minutes. Your session code is in the booking.'))
      .toEqual(['Maya accepted your booking', 'Arrives in about 30 minutes. Your session code is in the booking.']);
    expect(await text('ana', 'booking.on_the_way', 'Your creator is on the way', 'Have your session code ready.'))
      .toEqual(['Maya is on the way', 'Have your session code ready.']);
    expect(await text('ana', 'payment.released', 'Payment released', 'Payment was released to the creator. You can leave a review.'))
      .toEqual(['Payment released', 'Payment was released to Maya. You can leave a review.']);
  });

  it('tells the creator what the client did', async () => {
    expect(await text('maya', 'booking.change_requested', 'Change requested', 'Upload a new version. Payment stays on hold until then.'))
      .toEqual(['Ana asked for a change', 'Upload a new version. Payment stays on hold until then.']);
    expect(await text('maya', 'booking.cancelled', 'Booking cancelled', 'The client cancelled this booking.'))
      .toEqual(['Booking cancelled', 'Ana cancelled this booking.']);
  });

  it('keeps the text when there is no name or no booking', async () => {
    h.db.booking.findUnique.mockResolvedValue({ clientId: 'ana' });
    expect(await text('ana', 'booking.accepted', 'Booking accepted', 'Your creator accepted. Your session code is in the booking.'))
      .toEqual(['Booking accepted', 'Your creator accepted. Your session code is in the booking.']);
    expect(await text('ana', 'support.reply', 'Makora support replied', 'Ask your creator.', {})).toEqual(['Makora support replied', 'Ask your creator.']);
  });

  it('shortens only a plain first and last name', () => {
    expect([shortName('Maya Torres'), shortName('Nora Lane Studio'), shortName('The Lens'), shortName(' Jo '), shortName(null)])
      .toEqual(['Maya', 'Nora Lane Studio', 'The Lens', 'Jo', null]);
    // A name is put in as it is, also with a "$&" in it.
    expect(withName({ title: 'T', body: 'The client left.' }, 'creator', '$& Co Ltd').body).toBe('$& Co Ltd left.');
  });
});
