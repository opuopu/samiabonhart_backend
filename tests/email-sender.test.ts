import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: h.send };
  },
}));
import { DEFAULT_SENDER, sendEmail } from '../src/lib/email';

const mail = { to: 'a@example.test', subject: 's', text: 't' };
const refused = (statusCode: number) => ({ data: null, error: { name: 'x', message: 'no', statusCode } });
const senders = () => h.send.mock.calls.map(([m]) => m.from);

beforeEach(() => {
  h.send.mockReset().mockResolvedValue({ data: { id: '1' }, error: null });
  vi.stubEnv('RESEND_API_KEY', 're_x');
});
afterEach(() => vi.unstubAllEnvs());

describe('email sender', () => {
  it('drops quote marks around EMAIL_FROM', async () => {
    vi.stubEnv('EMAIL_FROM', '"Shop <hi@example.test>"');
    await sendEmail(mail);
    expect(senders()).toEqual(['Shop <hi@example.test>']);
  });

  it.each([403, 422])('uses the default sender when the configured one is refused (%i)', async (status) => {
    vi.stubEnv('EMAIL_FROM', 'Shop <hi@example.test>');
    h.send.mockResolvedValueOnce(refused(status));
    await sendEmail(mail);
    expect(senders()).toEqual(['Shop <hi@example.test>', DEFAULT_SENDER]);
  });

  it('does not send twice for other errors', async () => {
    vi.stubEnv('EMAIL_FROM', 'Shop <hi@example.test>');
    h.send.mockResolvedValue(refused(500));
    await expect(sendEmail(mail)).rejects.toThrow('Email send failed');
    expect(h.send).toHaveBeenCalledTimes(1);
  });

  it('fails when the default sender is refused too', async () => {
    vi.stubEnv('EMAIL_FROM', '');
    h.send.mockResolvedValue(refused(403));
    await expect(sendEmail(mail)).rejects.toThrow('Email send failed');
    expect(senders()).toEqual([DEFAULT_SENDER]);
  });
});
