ALTER TABLE "AssetPerson" ADD COLUMN IF NOT EXISTS "externalId" VARCHAR(128);

CREATE UNIQUE INDEX IF NOT EXISTS "AssetPerson_teamId_externalId_key"
  ON "AssetPerson" ("teamId", "externalId")
  WHERE "externalId" IS NOT NULL;

ALTER TABLE "AssetPersonType" ADD COLUMN IF NOT EXISTS "visibilityScope" VARCHAR(20) NOT NULL DEFAULT 'all';

CREATE TABLE IF NOT EXISTS "AssetPersonTypePermission" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "personTypeId" UUID NOT NULL,
  "principalType" VARCHAR(20) NOT NULL,
  "principalSlug" VARCHAR(128) NOT NULL,
  "role" VARCHAR(20) NOT NULL DEFAULT 'manage',
  "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AssetPersonTypePermission_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "AssetPersonTypePermission_personTypeId_principalType_principalSlug_key"
  ON "AssetPersonTypePermission" ("personTypeId", "principalType", "principalSlug");

CREATE INDEX IF NOT EXISTS "AssetPersonTypePermission_personTypeId_idx"
  ON "AssetPersonTypePermission" ("personTypeId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'AssetPersonTypePermission_personTypeId_fkey'
  ) THEN
    ALTER TABLE "AssetPersonTypePermission"
      ADD CONSTRAINT "AssetPersonTypePermission_personTypeId_fkey"
      FOREIGN KEY ("personTypeId") REFERENCES "AssetPersonType"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "PersonVector_teamId_personTypeId_status_enabled_idx"
  ON "PersonVector" ("teamId", "personTypeId", "status", "enabled");
