-- Read only. Bookings where a promo code was given back to the client as if they had paid it.
-- Covers bookings made before promo discounts had their own ledger line: the promo went into the wallet
-- and was spent on the booking in the same moment, so the two lines are matched by user and time.
-- too_much_cents: what the client got back above what they really paid.
-- A row with too_much_cents = 0 still got part of the promo in a split or a late cancel, so look at it too.
WITH old_promo AS (
  SELECT s."bookingId", p."amountCents" AS promo_cents
  FROM "ledger_entries" p
  JOIN "ledger_entries" s
    ON s."userId" = p."userId" AND s."kind" = 'CREDIT_SPEND' AND s."amountCents" >= p."amountCents"
   AND s."createdAt" BETWEEN p."createdAt" AND p."createdAt" + INTERVAL '2 seconds'
  WHERE p."kind" = 'CREDIT_ISSUE' AND p."idempotencyKey" LIKE 'promo:%'
), money AS (
  SELECT o."bookingId", o.promo_cents,
    COALESCE(SUM(l."amountCents") FILTER (WHERE l."kind" IN ('CHARGE', 'CREDIT_SPEND')), 0) - o.promo_cents AS paid_cents,
    COALESCE(SUM(l."amountCents") FILTER (WHERE l."kind" IN ('REFUND', 'CREDIT_ISSUE')), 0) AS back_cents,
    COALESCE(SUM(l."amountCents") FILTER (WHERE l."kind" = 'PROMO_RETURN'), 0) AS returned_to_makora_cents
  FROM old_promo o JOIN "ledger_entries" l ON l."bookingId" = o."bookingId"
  GROUP BY o."bookingId", o.promo_cents
)
SELECT b."id", b."clientId", b."status"::text, b."cancelTier"::text, b."priceCents", m.promo_cents, m.paid_cents, m.back_cents,
  GREATEST(m.back_cents - m.paid_cents, 0) AS too_much_cents
FROM money m JOIN "bookings" b ON b."id" = m."bookingId"
WHERE m.back_cents > 0 AND m.returned_to_makora_cents = 0
ORDER BY b."createdAt";
