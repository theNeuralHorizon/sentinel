-- Applied once when the Postgres volume is empty.
-- Creates the n8n database and the schema that holds the Sentinel tables.

CREATE DATABASE n8n;

\c sentinel

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "vector";

-- The API creates its tables in this schema on first start. Having it from the
-- beginning means psql and the seed script always use the same tables.
CREATE SCHEMA IF NOT EXISTS sentinel;
