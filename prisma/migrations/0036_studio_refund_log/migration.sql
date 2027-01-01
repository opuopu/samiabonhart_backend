-- Each refund of a Studio payment with its own date and amount: [{ "at": ISO date, "amountCents": number }].
ALTER TABLE "studio_payments" ADD COLUMN "refundLog" JSONB NOT NULL DEFAULT '[]';
