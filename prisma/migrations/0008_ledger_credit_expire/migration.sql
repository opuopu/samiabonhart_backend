-- Unspent credit written off at expiry is a money move: it goes in the ledger.
ALTER TYPE "LedgerKind" ADD VALUE 'CREDIT_EXPIRE';
