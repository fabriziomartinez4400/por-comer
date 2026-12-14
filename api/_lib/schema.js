// Postgres schema for multi-user Por comer. Every statement is idempotent, so
// /api/admin/setup can run it again safely. Statements are separate strings
// because the Neon HTTP driver runs one statement per query.
// Columns added after the first setup. data.js also runs these once per cold start,
// so a deploy works before anyone re-runs /api/admin/setup.
export const MIGRATIONS = [
  `ALTER TABLE list_items ADD COLUMN IF NOT EXISTS priority text CHECK (priority IN ('must','maybe','nope'))`,
  // Several lists per person: where WhatsApp reels land, and invite links to share a list with friends.
  `ALTER TABLE users ADD COLUMN IF NOT EXISTS home_list_id uuid REFERENCES lists(id) ON DELETE SET NULL`,
  `CREATE TABLE IF NOT EXISTS list_invites (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash text NOT NULL UNIQUE,
    list_id uuid NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('editor','viewer')),
    created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    uses integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz)`,
  `CREATE INDEX IF NOT EXISTS list_members_user ON list_members (user_id)`,
  // Sign in with a WhatsApp number: one row per code sent (hashed), at most 5 tries each.
  `CREATE TABLE IF NOT EXISTS login_codes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    phone text NOT NULL,
    code_hash text NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS login_codes_phone ON login_codes (phone, created_at DESC)`
];
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    display_name text,
    created_at timestamptz NOT NULL DEFAULT now())`,
  // One row per channel a person writes from. external_id = E.164 phone or Instagram-scoped id.
  `CREATE TABLE IF NOT EXISTS identities (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel text NOT NULL CHECK (channel IN ('whatsapp','instagram')),
    external_id text NOT NULL,
    verified_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (channel, external_id))`,
  // Shared catalogue of real places. A place used by more than one list is copied
  // before an edit (copy on write), so nobody changes another person's pin.
  `CREATE TABLE IF NOT EXISTS places (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    address text NOT NULL DEFAULT '',
    area text NOT NULL DEFAULT '',
    city text NOT NULL DEFAULT '',
    country text NOT NULL DEFAULT '',
    lat double precision,
    lng double precision,
    gmaps_url text NOT NULL DEFAULT '',
    category text NOT NULL DEFAULT '',
    cuisine text[] NOT NULL DEFAULT '{}',
    price text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS places_city_name ON places (city, lower(name))`,
  `CREATE TABLE IF NOT EXISTS lists (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS list_members (
    list_id uuid NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('owner','editor','viewer')),
    PRIMARY KEY (list_id, user_id))`,
  `CREATE TABLE IF NOT EXISTS list_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    list_id uuid NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    place_id uuid NOT NULL REFERENCES places(id),
    status text NOT NULL DEFAULT 'Want to go' CHECK (status IN ('Want to go','Visited','Not interested')),
    priority text CHECK (priority IN ('must','maybe','nope')),
    rating smallint CHECK (rating BETWEEN 1 AND 5),
    visited_on date,
    review text NOT NULL DEFAULT '',
    notes text NOT NULL DEFAULT '',
    must_order text NOT NULL DEFAULT '',
    offer text NOT NULL DEFAULT '',
    offer_until date,
    recommended_by text NOT NULL DEFAULT '',
    recommender_url text NOT NULL DEFAULT '',
    source_video text NOT NULL DEFAULT '',
    source_key text,
    thumbnail_url text NOT NULL DEFAULT '',
    added_via text NOT NULL DEFAULT '',
    legacy_notion_id text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now())`,
  // Added after launch: each list's own tier for a place (null = not classified yet).
  ...MIGRATIONS,
  `CREATE INDEX IF NOT EXISTS list_items_list ON list_items (list_id, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS list_items_source ON list_items (list_id, source_key) WHERE source_key IS NOT NULL`,
  // The ?k= value in a link. Only its SHA-256 is stored, so a database leak does not leak links.
  `CREATE TABLE IF NOT EXISTS access_links (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash text NOT NULL UNIQUE,
    list_id uuid NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    user_id uuid REFERENCES users(id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('edit','view')),
    city_filter text,
    lang text NOT NULL DEFAULT 'es' CHECK (lang IN ('es','en')),
    label text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz)`,
  // One row per reel received from WhatsApp or Instagram (used from phase 2: limits, debugging).
  `CREATE TABLE IF NOT EXISTS reel_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid REFERENCES users(id) ON DELETE CASCADE,
    list_id uuid REFERENCES lists(id) ON DELETE CASCADE,
    channel text,
    source text,
    status text NOT NULL DEFAULT 'received',
    places_added integer NOT NULL DEFAULT 0,
    error text,
    created_at timestamptz NOT NULL DEFAULT now())`
];
