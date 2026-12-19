-- My Atlas: famous places per city (additive; no existing table is touched).
-- atlas_places        one row per place the owner keeps for a city: fetched from OpenStreetMap (ranked by Wikidata)
--                     or added from search; the owner's marks (seen / liked) live on the same row.
-- atlas_place_cities  which cities were already looked up, so OpenStreetMap is asked only once per city.
CREATE TABLE IF NOT EXISTS atlas_places (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  city_key TEXT NOT NULL,            -- COUNTRY|normalised city name, same key the globe uses
  ref TEXT NOT NULL,                 -- 'osm:n123' / 'osm:w456' / 'osm:r789', or 'custom:<uuid>'
  name TEXT NOT NULL,
  name_fa TEXT,
  name_en TEXT,
  kind TEXT,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  wikidata TEXT,
  score REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'osm',
  seen_at TEXT,
  liked INTEGER NOT NULL DEFAULT 0,
  trip_id TEXT,
  note TEXT,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_id, city_key, ref)
);
CREATE INDEX IF NOT EXISTS atlas_places_city ON atlas_places (owner_id, city_key, hidden, score DESC);

CREATE TABLE IF NOT EXISTS atlas_place_cities (
  owner_id TEXT NOT NULL,
  city_key TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  found INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, city_key)
);
