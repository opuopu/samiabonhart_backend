-- The numbered contract with its filled values, fixed when sent. Empty for an own PDF and for contracts sent before this.
ALTER TABLE "studio_contracts" ADD COLUMN "document" JSONB;
