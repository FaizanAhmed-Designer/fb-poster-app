require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PG_HOST || '127.0.0.1',
  port: Number(process.env.PG_PORT || 5432),
  user: process.env.PG_USER || 'fbposter',
  password: process.env.PG_PASSWORD || 'change-me',
  database: process.env.PG_DATABASE || 'fbposter_saas',
  max: 10,
});

async function init() {
  await pool.query(`
    create extension if not exists pgcrypto;

    create table if not exists users (
      id            uuid primary key default gen_random_uuid(),
      email         text not null unique,
      password_hash text not null,
      credits       integer not null default 0,
      stripe_customer_id text,
      is_active     boolean not null default true,
      created_at    timestamptz not null default now()
    );

    -- Every credit change is an immutable ledger row (audit + anti-tamper).
    create table if not exists credit_ledger (
      id          uuid primary key default gen_random_uuid(),
      user_id     uuid not null references users(id) on delete cascade,
      delta       integer not null,
      reason      text not null,
      ref         text,
      created_at  timestamptz not null default now()
    );
    create index if not exists credit_ledger_user_idx on credit_ledger (user_id, created_at);

    -- FB page tokens live ONLY on the server, encrypted at rest (AES-256-GCM).
    create table if not exists fb_tokens (
      id            uuid primary key default gen_random_uuid(),
      user_id       uuid not null references users(id) on delete cascade,
      page_id       text not null,
      page_name     text not null default '',
      token_cipher  text not null,
      token_iv      text not null,
      token_tag     text not null,
      created_at    timestamptz not null default now(),
      updated_at    timestamptz not null default now(),
      unique (user_id, page_id)
    );

    -- Server-side record of every post attempt (idempotency + billing proof).
    create table if not exists post_log (
      id            uuid primary key default gen_random_uuid(),
      user_id       uuid not null references users(id) on delete cascade,
      page_id       text not null,
      file_hash     text not null default '',
      idempotency_key text,
      status        text not null default 'pending',
      fb_post_id    text,
      credits_spent integer not null default 0,
      error         text,
      created_at    timestamptz not null default now(),
      updated_at    timestamptz not null default now()
    );
    create unique index if not exists post_log_idem_idx
      on post_log (user_id, idempotency_key) where idempotency_key is not null;

    create table if not exists processed_webhooks (
      event_id    text primary key,
      created_at  timestamptz not null default now()
    );
  `);
}

module.exports = { pool, init };
