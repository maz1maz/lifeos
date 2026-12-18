-- My Atlas («اطلس سفرهای من») — schema v1.
-- Additive only: creates new atlas_* tables in the existing pdmaz-db D1 database and never touches `kv`.
-- Apply:  npx wrangler d1 migrations apply pdmaz-db --local    (dev)
--         npx wrangler d1 migrations apply pdmaz-db --remote   (production, after approval)
-- Conventions: ids are random UUIDs (TEXT); local calendar dates are 'YYYY-MM-DD' (the traveller's local day);
-- instants are UTC ISO-8601 strings; timezones are IANA ids; coordinates are WGS84 decimal degrees (lat, lng);
-- visibility ∈ private|unlisted|public (default private); deleted_at = soft delete.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS atlas_settings (
  owner_id TEXT PRIMARY KEY,
  home_country TEXT,
  home_city TEXT,
  home_lat REAL,
  home_lng REAL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  map_style_url TEXT,
  map_attribution TEXT,
  public_enabled INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS atlas_trips (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  intro TEXT NOT NULL DEFAULT '',
  conclusion TEXT NOT NULL DEFAULT '',
  country_code TEXT,
  city TEXT,
  lat REAL,
  lng REAL,
  timezone TEXT,
  start_date TEXT,
  end_date TEXT,
  travel_type TEXT NOT NULL DEFAULT 'leisure',
  status TEXT NOT NULL DEFAULT 'completed',
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','unlisted','public')),
  is_draft INTEGER NOT NULL DEFAULT 1,
  hide_coords INTEGER NOT NULL DEFAULT 0,
  hide_dates INTEGER NOT NULL DEFAULT 0,
  hide_accommodation INTEGER NOT NULL DEFAULT 1,
  hide_companions INTEGER NOT NULL DEFAULT 1,
  rating INTEGER CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  would_revisit INTEGER,
  favorite INTEGER NOT NULL DEFAULT 0,
  favorite_food TEXT NOT NULL DEFAULT '',
  favorite_memory TEXT NOT NULL DEFAULT '',
  soundtrack_url TEXT NOT NULL DEFAULT '',
  accommodation TEXT NOT NULL DEFAULT '',
  private_notes TEXT NOT NULL DEFAULT '',
  cover_media_id TEXT,
  wishlist_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_trips_owner_slug ON atlas_trips(owner_id, slug);
CREATE INDEX IF NOT EXISTS atlas_trips_owner_start ON atlas_trips(owner_id, start_date);
CREATE INDEX IF NOT EXISTS atlas_trips_visibility ON atlas_trips(owner_id, visibility, is_draft, deleted_at);

CREATE TABLE IF NOT EXISTS atlas_destinations (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  country_code TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  timezone TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS atlas_destinations_owner ON atlas_destinations(owner_id, country_code, city);

CREATE TABLE IF NOT EXISTS atlas_trip_destinations (
  trip_id TEXT NOT NULL REFERENCES atlas_trips(id) ON DELETE CASCADE,
  destination_id TEXT NOT NULL REFERENCES atlas_destinations(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  arrive_date TEXT,
  depart_date TEXT,
  PRIMARY KEY (trip_id, destination_id)
);
CREATE INDEX IF NOT EXISTS atlas_trip_destinations_dest ON atlas_trip_destinations(destination_id);

CREATE TABLE IF NOT EXISTS atlas_transport_segments (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL REFERENCES atlas_trips(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'flight',
  from_name TEXT NOT NULL DEFAULT '',
  from_code TEXT,
  from_lat REAL,
  from_lng REAL,
  to_name TEXT NOT NULL DEFAULT '',
  to_code TEXT,
  to_lat REAL,
  to_lng REAL,
  depart_date TEXT,
  arrive_date TEXT,
  carrier TEXT NOT NULL DEFAULT '',
  flight_number TEXT NOT NULL DEFAULT '',
  booking_ref TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS atlas_segments_trip ON atlas_transport_segments(trip_id, sort_order);

CREATE TABLE IF NOT EXISTS atlas_memories (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  trip_id TEXT REFERENCES atlas_trips(id) ON DELETE SET NULL,
  client_key TEXT,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'moment',
  mood TEXT,
  local_date TEXT,
  local_time TEXT,
  timezone TEXT,
  occurred_at TEXT,
  place_name TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  country_code TEXT,
  city TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  weather TEXT NOT NULL DEFAULT '',
  temperature REAL,
  private_notes TEXT NOT NULL DEFAULT '',
  companions TEXT NOT NULL DEFAULT '[]',
  favorite INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','unlisted','public')),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_memories_client_key ON atlas_memories(owner_id, client_key);
CREATE INDEX IF NOT EXISTS atlas_memories_trip ON atlas_memories(trip_id, local_date, sort_order);
CREATE INDEX IF NOT EXISTS atlas_memories_owner_date ON atlas_memories(owner_id, local_date);

CREATE TABLE IF NOT EXISTS atlas_media (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  trip_id TEXT REFERENCES atlas_trips(id) ON DELETE SET NULL,
  memory_id TEXT REFERENCES atlas_memories(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image','video','audio')),
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  duration REAL,
  original_key TEXT NOT NULL,
  display_key TEXT,
  thumb_key TEXT,
  derived_bytes INTEGER NOT NULL DEFAULT 0,
  taken_at TEXT,
  lat REAL,
  lng REAL,
  caption TEXT NOT NULL DEFAULT '',
  public_original INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS atlas_media_trip ON atlas_media(trip_id, sort_order);
CREATE INDEX IF NOT EXISTS atlas_media_memory ON atlas_media(memory_id, sort_order);

CREATE TABLE IF NOT EXISTS atlas_tags (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_tags_owner_name ON atlas_tags(owner_id, name);

CREATE TABLE IF NOT EXISTS atlas_memory_tags (
  memory_id TEXT NOT NULL REFERENCES atlas_memories(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES atlas_tags(id) ON DELETE CASCADE,
  PRIMARY KEY (memory_id, tag_id)
);

CREATE TABLE IF NOT EXISTS atlas_companions (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_companions_owner_name ON atlas_companions(owner_id, name);

CREATE TABLE IF NOT EXISTS atlas_trip_companions (
  trip_id TEXT NOT NULL REFERENCES atlas_trips(id) ON DELETE CASCADE,
  companion_id TEXT NOT NULL REFERENCES atlas_companions(id) ON DELETE CASCADE,
  PRIMARY KEY (trip_id, companion_id)
);

CREATE TABLE IF NOT EXISTS atlas_wishlist (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  country_code TEXT,
  city TEXT NOT NULL DEFAULT '',
  lat REAL,
  lng REAL,
  target_year INTEGER,
  priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
  reason TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  cover_media_id TEXT,
  status TEXT NOT NULL DEFAULT 'dreaming',
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private','unlisted','public')),
  trip_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS atlas_wishlist_owner ON atlas_wishlist(owner_id, deleted_at);

CREATE TABLE IF NOT EXISTS atlas_achievements (
  owner_id TEXT NOT NULL,
  code TEXT NOT NULL,
  unlocked_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, code)
);

CREATE TABLE IF NOT EXISTS atlas_share_links (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('trip','memory')),
  target_id TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS atlas_share_token ON atlas_share_links(token_hash);
CREATE INDEX IF NOT EXISTS atlas_share_target ON atlas_share_links(target_type, target_id);
