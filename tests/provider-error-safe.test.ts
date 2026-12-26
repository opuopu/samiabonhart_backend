import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import AppError from '../src/errors/AppError';
import globalErrorHandler, { PAYMENT_ERROR_MESSAGE, isProviderError } from '../src/middlewares/globalErrorhandler';

function run(err: unknown) {
  const out: { status?: number; body?: Record<string, unknown> } = {};
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      out.body = body;
      return this;
    },
  };
  globalErrorHandler(err, { originalUrl: '/api/v1/bookings/x/refund-no-delivery' } as never, res as never, vi.fn());
  return out;
}

describe('provider errors never reach the client', () => {
  it('maps a Stripe invalid request error to a safe message', () => {
    const err = new Stripe.errors.StripeInvalidRequestError({
      type: 'invalid_request_error',
      message: "No such payment_intent: 'qa_pi_123'",
      requestId: 'req_abc',
    } as never);
    expect(isProviderError(err)).toBe(true);
    const { status, body } = run(err);
    expect(status).toBe(502);
    expect(body?.message).toBe(PAYMENT_ERROR_MESSAGE);
    expect(body?.code).toBe('PAYMENT_PROVIDER_ERROR');
    const text = JSON.stringify(body);
    expect(text).not.toContain('qa_pi_123');
    expect(text).not.toContain('req_abc');
    expect(text).not.toContain('payment_intent');
  });

  it('maps plain objects shaped like Stripe errors', () => {
    const { body } = run(Object.assign(new Error("No such payment_intent: 'pi_1'"), { type: 'StripeCardError' }));
    expect(body?.message).toBe(PAYMENT_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toContain('pi_1');
  });

  it('leaves app errors alone', () => {
    const { status, body } = run(new AppError(409, 'Already refunded'));
    expect(status).toBe(409);
    expect(body?.message).toBe('Already refunded');
  });
});
