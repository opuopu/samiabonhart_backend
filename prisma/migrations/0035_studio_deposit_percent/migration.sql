-- The percent of an invoice deposit, kept so the deposit follows the total of a draft.
ALTER TABLE "studio_invoices" ADD COLUMN "depositPct" INTEGER;
