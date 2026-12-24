-- The centre of the city or district a creator chose. Until now only its ~5 km cell was
-- kept, so distances could start up to ~3.3 km from the place they picked.
ALTER TABLE "creator_locations"
    ADD COLUMN "lat" DOUBLE PRECISION,
    ADD COLUMN "lng" DOUBLE PRECISION,
    ADD COLUMN "googlePlaceId" TEXT,
    ADD COLUMN "areaNameEn" TEXT,
    ADD COLUMN "areaNameAr" TEXT,
    ADD COLUMN "countryCode" TEXT;

-- Home cities already chosen, from the city list.
UPDATE "creator_locations" l
SET "lat" = c.lat, "lng" = c.lng
FROM (VALUES
    ('riyadh', 24.7136::float8, 46.6753::float8),
    ('jeddah', 21.4858::float8, 39.1925::float8),
    ('makkah', 21.3891::float8, 39.8579::float8),
    ('madinah', 24.5247::float8, 39.5692::float8),
    ('dammam', 26.4207::float8, 50.0888::float8),
    ('khobar', 26.2172::float8, 50.1971::float8),
    ('dhahran', 26.2361::float8, 50.0393::float8),
    ('jubail', 27.0046::float8, 49.646::float8),
    ('hofuf', 25.3833::float8, 49.5833::float8),
    ('taif', 21.2703::float8, 40.4158::float8),
    ('tabuk', 28.3835::float8, 36.5662::float8),
    ('abha', 18.2164::float8, 42.5053::float8),
    ('khamis-mushait', 18.3::float8, 42.7333::float8),
    ('buraidah', 26.326::float8, 43.975::float8),
    ('hail', 27.5114::float8, 41.7208::float8),
    ('jazan', 16.8892::float8, 42.5511::float8),
    ('najran', 17.4917::float8, 44.1322::float8),
    ('yanbu', 24.0895::float8, 38.0618::float8),
    ('al-kharj', 24.1556::float8, 47.3346::float8),
    ('al-ula', 26.6085::float8, 37.9232::float8),
    ('dubai', 25.2048::float8, 55.2708::float8),
    ('abu-dhabi', 24.4539::float8, 54.3773::float8),
    ('sharjah', 25.3463::float8, 55.4209::float8),
    ('al-ain', 24.2075::float8, 55.7447::float8),
    ('kuwait-city', 29.3759::float8, 47.9774::float8),
    ('doha', 25.2854::float8, 51.531::float8),
    ('manama', 26.2285::float8, 50.586::float8),
    ('muscat', 23.588::float8, 58.3829::float8),
    ('amman', 31.9539::float8, 35.9106::float8),
    ('cairo', 30.0444::float8, 31.2357::float8),
    ('alexandria', 31.2001::float8, 29.9187::float8),
    ('london', 51.5072::float8, -0.1276::float8)
) AS c(id, lat, lng)
WHERE l."source" = 'CITY' AND l."cityId" = c.id;

-- A device location stays a cell: only a chosen city or district may have a centre.
ALTER TABLE "creator_locations"
    ADD CONSTRAINT "creator_locations_centre_check"
        CHECK (("lat" IS NULL) = ("lng" IS NULL) AND ("source" = 'CITY' OR "lat" IS NULL));
