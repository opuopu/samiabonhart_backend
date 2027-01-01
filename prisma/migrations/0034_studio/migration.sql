-- CreateEnum
CREATE TYPE "SubscriptionTier" AS ENUM ('PLUS', 'STUDIO');

-- CreateEnum
CREATE TYPE "StudioClientSource" AS ENUM ('MAKORA', 'OWN');

-- CreateEnum
CREATE TYPE "StudioProjectStatus" AS ENUM ('INQUIRY', 'BOOKED', 'IN_PROGRESS', 'DELIVERED', 'PAID');

-- CreateEnum
CREATE TYPE "StudioEventSource" AS ENUM ('OWN', 'BOOKING_REQUEST');

-- CreateEnum
CREATE TYPE "StudioRequestStatus" AS ENUM ('AWAITING_DEPOSIT', 'PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "StudioInvoiceStatus" AS ENUM ('DRAFT', 'SENT', 'PARTIAL', 'PAID', 'VOID');

-- CreateEnum
CREATE TYPE "StudioPaymentMethod" AS ENUM ('CARD', 'MANUAL');

-- CreateEnum
CREATE TYPE "StudioPaymentKind" AS ENUM ('DEPOSIT', 'BALANCE', 'FULL', 'BOOKING_DEPOSIT');

-- CreateEnum
CREATE TYPE "StudioPaymentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED');

-- CreateEnum
CREATE TYPE "StudioContractStatus" AS ENUM ('DRAFT', 'SENT', 'SIGNED', 'DECLINED', 'EXPIRED', 'VOID');

-- CreateEnum
CREATE TYPE "StudioFileStatus" AS ENUM ('UPLOADING', 'READY', 'REJECTED');

-- CreateEnum
CREATE TYPE "AgencyLeadStatus" AS ENUM ('NEW', 'CONTACTED', 'WON', 'LOST');

-- CreateEnum
CREATE TYPE "AgencyLeadSource" AS ENUM ('SETTINGS', 'CODE_SCREEN', 'STUDIO', 'WEBSITE');

-- AlterTable
ALTER TABLE "subscriptions" ADD COLUMN     "tier" "SubscriptionTier" NOT NULL DEFAULT 'PLUS';

-- CreateTable
CREATE TABLE "studio_profiles" (
    "creatorId" TEXT NOT NULL,
    "businessName" VARCHAR(120),
    "logoFileId" TEXT,
    "address" VARCHAR(300),
    "taxIdEnc" TEXT,
    "invoicePrefix" VARCHAR(10) NOT NULL DEFAULT '',
    "nextInvoiceNo" INTEGER NOT NULL DEFAULT 1,
    "defaultTerms" VARCHAR(2000) NOT NULL DEFAULT '',
    "defaultTaxBp" INTEGER NOT NULL DEFAULT 0,
    "remindersOn" BOOLEAN NOT NULL DEFAULT true,
    "reminderDays" INTEGER[] DEFAULT ARRAY[-3, 0, 3, 7]::INTEGER[],
    "taxSetAsidePct" INTEGER NOT NULL DEFAULT 25,
    "bookingLinkOn" BOOLEAN NOT NULL DEFAULT false,
    "welcomeSeenAt" TIMESTAMP(3),
    "setupDismissedAt" TIMESTAMP(3),
    "timeZone" TEXT NOT NULL DEFAULT 'America/New_York',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_profiles_pkey" PRIMARY KEY ("creatorId")
);

-- CreateTable
CREATE TABLE "studio_clients" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "email" VARCHAR(254),
    "phone" VARCHAR(32),
    "company" VARCHAR(120),
    "notes" VARCHAR(4000) NOT NULL DEFAULT '',
    "source" "StudioClientSource" NOT NULL DEFAULT 'OWN',
    "makoraUserId" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_projects" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "status" "StudioProjectStatus" NOT NULL DEFAULT 'INQUIRY',
    "dueDate" DATE,
    "priceCents" INTEGER,
    "notes" VARCHAR(4000) NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_events" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "clientId" TEXT,
    "title" VARCHAR(120) NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "place" VARCHAR(200),
    "reminderMin" INTEGER,
    "reminderSentAt" TIMESTAMP(3),
    "source" "StudioEventSource" NOT NULL DEFAULT 'OWN',
    "requestId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_services" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "durationMin" INTEGER NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "depositPct" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sort" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_booking_requests" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "serviceName" VARCHAR(80) NOT NULL,
    "durationMin" INTEGER NOT NULL,
    "priceCents" INTEGER NOT NULL,
    "depositCents" INTEGER NOT NULL DEFAULT 0,
    "name" VARCHAR(120) NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "message" VARCHAR(1000) NOT NULL DEFAULT '',
    "startsAt" TIMESTAMP(3) NOT NULL,
    "status" "StudioRequestStatus" NOT NULL DEFAULT 'PENDING',
    "publicToken" TEXT NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_booking_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_invoices" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "projectId" TEXT,
    "number" VARCHAR(24),
    "status" "StudioInvoiceStatus" NOT NULL DEFAULT 'DRAFT',
    "currency" TEXT NOT NULL DEFAULT 'usd',
    "subtotalCents" INTEGER NOT NULL DEFAULT 0,
    "discountCents" INTEGER NOT NULL DEFAULT 0,
    "taxBp" INTEGER NOT NULL DEFAULT 0,
    "taxCents" INTEGER NOT NULL DEFAULT 0,
    "totalCents" INTEGER NOT NULL DEFAULT 0,
    "depositCents" INTEGER NOT NULL DEFAULT 0,
    "paidCents" INTEGER NOT NULL DEFAULT 0,
    "refundedCents" INTEGER NOT NULL DEFAULT 0,
    "dueDate" DATE,
    "notes" VARCHAR(2000) NOT NULL DEFAULT '',
    "fromSnapshot" JSONB,
    "toSnapshot" JSONB,
    "publicToken" TEXT,
    "sentAt" TIMESTAMP(3),
    "viewedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "voidedAt" TIMESTAMP(3),
    "overdueToldAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_invoice_lines" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "unitPriceCents" INTEGER NOT NULL,
    "sort" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "studio_invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_payments" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT,
    "requestId" TEXT,
    "kind" "StudioPaymentKind" NOT NULL,
    "method" "StudioPaymentMethod" NOT NULL,
    "status" "StudioPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "amountCents" INTEGER NOT NULL,
    "feeCents" INTEGER NOT NULL DEFAULT 0,
    "netCents" INTEGER NOT NULL DEFAULT 0,
    "refundedCents" INTEGER NOT NULL DEFAULT 0,
    "manualNote" VARCHAR(200),
    "stripeAccountId" TEXT,
    "checkoutSessionId" TEXT,
    "paymentIntentId" TEXT,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_reminder_logs" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "studio_reminder_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_contracts" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "projectId" TEXT,
    "title" VARCHAR(120) NOT NULL,
    "templateKey" VARCHAR(40) NOT NULL,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "bodyText" TEXT NOT NULL DEFAULT '',
    "bodyHash" TEXT,
    "status" "StudioContractStatus" NOT NULL DEFAULT 'DRAFT',
    "publicToken" TEXT,
    "sentAt" TIMESTAMP(3),
    "viewedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "signerName" VARCHAR(120),
    "signerIp" VARCHAR(64),
    "signerAgent" VARCHAR(400),
    "consentText" TEXT,
    "signedKey" TEXT,
    "signedMailAt" TIMESTAMP(3),
    "audit" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "studio_contracts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "studio_files" (
    "id" TEXT NOT NULL,
    "creatorId" TEXT NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "mime" VARCHAR(120) NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "status" "StudioFileStatus" NOT NULL DEFAULT 'UPLOADING',
    "clientId" TEXT,
    "projectId" TEXT,
    "invoiceId" TEXT,
    "contractId" TEXT,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "studio_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agency_leads" (
    "id" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "agencyName" VARCHAR(160) NOT NULL,
    "workEmail" VARCHAR(254) NOT NULL,
    "creatorsRange" VARCHAR(12) NOT NULL,
    "message" VARCHAR(2000) NOT NULL DEFAULT '',
    "source" "AgencyLeadSource" NOT NULL,
    "userId" TEXT,
    "status" "AgencyLeadStatus" NOT NULL DEFAULT 'NEW',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agency_leads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "studio_clients_creatorId_archivedAt_name_idx" ON "studio_clients"("creatorId", "archivedAt", "name");

-- CreateIndex
CREATE INDEX "studio_clients_creatorId_email_idx" ON "studio_clients"("creatorId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "studio_clients_creatorId_makoraUserId_key" ON "studio_clients"("creatorId", "makoraUserId");

-- CreateIndex
CREATE INDEX "studio_projects_creatorId_clientId_idx" ON "studio_projects"("creatorId", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "studio_events_requestId_key" ON "studio_events"("requestId");

-- CreateIndex
CREATE INDEX "studio_events_creatorId_startsAt_idx" ON "studio_events"("creatorId", "startsAt");

-- CreateIndex
CREATE INDEX "studio_events_reminderSentAt_startsAt_idx" ON "studio_events"("reminderSentAt", "startsAt");

-- CreateIndex
CREATE INDEX "studio_services_creatorId_active_sort_idx" ON "studio_services"("creatorId", "active", "sort");

-- CreateIndex
CREATE UNIQUE INDEX "studio_booking_requests_publicToken_key" ON "studio_booking_requests"("publicToken");

-- CreateIndex
CREATE INDEX "studio_booking_requests_creatorId_status_startsAt_idx" ON "studio_booking_requests"("creatorId", "status", "startsAt");

-- CreateIndex
CREATE INDEX "studio_booking_requests_status_expiresAt_idx" ON "studio_booking_requests"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "studio_invoices_publicToken_key" ON "studio_invoices"("publicToken");

-- CreateIndex
CREATE INDEX "studio_invoices_creatorId_status_dueDate_idx" ON "studio_invoices"("creatorId", "status", "dueDate");

-- CreateIndex
CREATE INDEX "studio_invoices_status_dueDate_idx" ON "studio_invoices"("status", "dueDate");

-- CreateIndex
CREATE UNIQUE INDEX "studio_invoices_creatorId_number_key" ON "studio_invoices"("creatorId", "number");

-- CreateIndex
CREATE INDEX "studio_invoice_lines_invoiceId_sort_idx" ON "studio_invoice_lines"("invoiceId", "sort");

-- CreateIndex
CREATE UNIQUE INDEX "studio_payments_checkoutSessionId_key" ON "studio_payments"("checkoutSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "studio_payments_paymentIntentId_key" ON "studio_payments"("paymentIntentId");

-- CreateIndex
CREATE INDEX "studio_payments_invoiceId_idx" ON "studio_payments"("invoiceId");

-- CreateIndex
CREATE INDEX "studio_payments_requestId_idx" ON "studio_payments"("requestId");

-- CreateIndex
CREATE INDEX "studio_payments_status_createdAt_idx" ON "studio_payments"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "studio_reminder_logs_invoiceId_kind_key" ON "studio_reminder_logs"("invoiceId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "studio_contracts_publicToken_key" ON "studio_contracts"("publicToken");

-- CreateIndex
CREATE INDEX "studio_contracts_creatorId_status_idx" ON "studio_contracts"("creatorId", "status");

-- CreateIndex
CREATE INDEX "studio_contracts_status_expiresAt_idx" ON "studio_contracts"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "studio_files_storageKey_key" ON "studio_files"("storageKey");

-- CreateIndex
CREATE INDEX "studio_files_creatorId_deletedAt_idx" ON "studio_files"("creatorId", "deletedAt");

-- CreateIndex
CREATE INDEX "studio_files_clientId_idx" ON "studio_files"("clientId");

-- CreateIndex
CREATE INDEX "studio_files_deletedAt_idx" ON "studio_files"("deletedAt");

-- CreateIndex
CREATE INDEX "agency_leads_status_createdAt_idx" ON "agency_leads"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "studio_profiles" ADD CONSTRAINT "studio_profiles_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_clients" ADD CONSTRAINT "studio_clients_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_projects" ADD CONSTRAINT "studio_projects_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_projects" ADD CONSTRAINT "studio_projects_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "studio_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_events" ADD CONSTRAINT "studio_events_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_events" ADD CONSTRAINT "studio_events_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "studio_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_events" ADD CONSTRAINT "studio_events_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "studio_booking_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_services" ADD CONSTRAINT "studio_services_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_booking_requests" ADD CONSTRAINT "studio_booking_requests_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_booking_requests" ADD CONSTRAINT "studio_booking_requests_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "studio_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_invoices" ADD CONSTRAINT "studio_invoices_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_invoices" ADD CONSTRAINT "studio_invoices_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "studio_clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_invoices" ADD CONSTRAINT "studio_invoices_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "studio_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_invoice_lines" ADD CONSTRAINT "studio_invoice_lines_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "studio_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_payments" ADD CONSTRAINT "studio_payments_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "studio_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_payments" ADD CONSTRAINT "studio_payments_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "studio_booking_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_reminder_logs" ADD CONSTRAINT "studio_reminder_logs_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "studio_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_contracts" ADD CONSTRAINT "studio_contracts_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_contracts" ADD CONSTRAINT "studio_contracts_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "studio_clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_contracts" ADD CONSTRAINT "studio_contracts_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "studio_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_files" ADD CONSTRAINT "studio_files_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creator_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_files" ADD CONSTRAINT "studio_files_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "studio_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_files" ADD CONSTRAINT "studio_files_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "studio_projects"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_files" ADD CONSTRAINT "studio_files_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "studio_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "studio_files" ADD CONSTRAINT "studio_files_contractId_fkey" FOREIGN KEY ("contractId") REFERENCES "studio_contracts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agency_leads" ADD CONSTRAINT "agency_leads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

