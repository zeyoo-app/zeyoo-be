-- Nearby campaigns: places campaigns are pinned to, the coarse location creators share,
-- and Local-only join checks. Needs PostGIS (geography + GiST index, ST_DWithin).
CREATE EXTENSION IF NOT EXISTS "postgis";

-- CreateEnum
CREATE TYPE "CreatorLocationSource" AS ENUM ('DEVICE', 'CITY');

-- AlterTable
ALTER TABLE "campaigns" ADD COLUMN "localOnly" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable. `point` is set from lat/lng by a trigger (below), so the app only ever
-- writes plain coordinates and the geography can never disagree with them.
CREATE TABLE "campaign_places" (
    "id" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "point" geography(Point, 4326),
    "radiusMeters" INTEGER NOT NULL,
    "googlePlaceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "campaign_places_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "campaign_places_lat_check" CHECK ("lat" BETWEEN -90 AND 90),
    CONSTRAINT "campaign_places_lng_check" CHECK ("lng" BETWEEN -180 AND 180),
    CONSTRAINT "campaign_places_radius_check"
        CHECK ("radiusMeters" IN (1000, 5000, 10000, 25000, 50000))
);

-- CreateTable
CREATE TABLE "creator_locations" (
    "userId" UUID NOT NULL,
    "geohash5" TEXT NOT NULL,
    "cityId" TEXT,
    "source" "CreatorLocationSource" NOT NULL,
    "rangeKm" INTEGER NOT NULL DEFAULT 25,
    "alertsEnabled" BOOLEAN NOT NULL DEFAULT false,
    "lastAlertAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "creator_locations_pkey" PRIMARY KEY ("userId"),
    -- Only ever a 5-character cell (~5 km): never a finer position.
    CONSTRAINT "creator_locations_geohash5_check"
        CHECK ("geohash5" ~ '^[0123456789bcdefghjkmnpqrstuvwxyz]{5}$'),
    CONSTRAINT "creator_locations_range_check" CHECK ("rangeKm" IN (5, 10, 25, 50))
);

-- CreateTable
CREATE TABLE "nearby_join_checks" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "passed" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nearby_join_checks_pkey" PRIMARY KEY ("id")
);

-- A trigger rather than a generated column: Prisma reads generated columns as drift.
CREATE FUNCTION "campaign_places_set_point"() RETURNS trigger AS $$
BEGIN
    NEW."point" := ST_SetSRID(ST_MakePoint(NEW."lng", NEW."lat"), 4326)::geography;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "campaign_places_set_point"
    BEFORE INSERT OR UPDATE OF "lat", "lng" ON "campaign_places"
    FOR EACH ROW EXECUTE FUNCTION "campaign_places_set_point"();

-- CreateIndex
CREATE INDEX "campaign_places_campaignId_idx" ON "campaign_places"("campaignId");

-- CreateIndex
CREATE INDEX "campaign_places_point_idx" ON "campaign_places" USING GIST ("point");

-- CreateIndex
CREATE INDEX "nearby_join_checks_userId_createdAt_idx" ON "nearby_join_checks"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "campaign_places" ADD CONSTRAINT "campaign_places_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
