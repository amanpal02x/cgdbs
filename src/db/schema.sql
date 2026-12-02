-- CoachGuide PostgreSQL Schema (Supabase Compatible)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS divisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  zone_code TEXT NOT NULL DEFAULT 'SECR',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stations_config (
  station_code TEXT PRIMARY KEY,
  division_id UUID REFERENCES divisions(id) ON DELETE SET NULL,
  display_token TEXT UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  config_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Upgrade path if stations_config already existed before divisions/display_token
ALTER TABLE stations_config
  ADD COLUMN IF NOT EXISTS division_id UUID REFERENCES divisions(id) ON DELETE SET NULL;

ALTER TABLE stations_config
  ADD COLUMN IF NOT EXISTS display_token TEXT;

CREATE INDEX IF NOT EXISTS idx_stations_division_id ON stations_config(division_id);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('SUPER_ADMIN', 'DIVISIONAL_ADMIN', 'STATION_ADMIN')),
  division_id UUID REFERENCES divisions(id) ON DELETE SET NULL,
  station_code TEXT REFERENCES stations_config(station_code) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_user_role_scope CHECK (
    (role = 'SUPER_ADMIN' AND division_id IS NULL AND station_code IS NULL) OR
    (role = 'DIVISIONAL_ADMIN' AND division_id IS NOT NULL AND station_code IS NULL) OR
    (role = 'STATION_ADMIN' AND station_code IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_users_division_id ON users(division_id);
CREATE INDEX IF NOT EXISTS idx_users_station_code ON users(station_code);

CREATE TABLE IF NOT EXISTS railkit_cache (
  cache_key TEXT PRIMARY KEY,
  payload_json JSONB NOT NULL,
  saved_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
