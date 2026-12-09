-- BackMarket Alertas — esquema Postgres estándar (Neon). Fase 2.
-- NO aplicado todavía: requiere confirmación explícita antes de ejecutarse contra Neon.
-- Sin RLS ni políticas de Supabase Auth: el acceso se controla desde el backend/worker con DATABASE_URL.
-- Idempotente: se puede volver a ejecutar.

create table if not exists alert_rules (
  id              uuid primary key default gen_random_uuid(),
  search_query    text not null,
  required_terms  text[] not null default '{}',   -- ej. {16GB}
  excluded_terms  text[] not null default '{}',   -- ej. {Air,M2,M3}
  max_price_usd   numeric(10,2) not null check (max_price_usd > 0),
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists alert_rules_active_idx on alert_rules (active) where active;

create table if not exists listings (
  id                       uuid primary key default gen_random_uuid(),
  rule_id                  uuid not null references alert_rules(id) on delete cascade,
  external_id              text not null,          -- "{productId}:{grado}" (ej. e3361f3d-...:12)
  title                    text not null,
  price_usd                numeric(10,2) not null check (price_usd > 0),
  condition                text,                   -- Fair | Good | Excellent | Premium
  url                      text not null,
  ram_gb                   int,
  storage_gb               int,
  chip                     text,
  screen_inch              numeric(4,1),
  cosmetic_note            text,                   -- 'ugly' | 'with sticker marks' (no se descartan; se muestran en alertas)
  last_notified_price_usd  numeric(10,2),
  first_seen_at            timestamptz not null default now(),
  last_seen_at             timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (rule_id, external_id)
);
create index if not exists listings_rule_price_idx on listings (rule_id, price_usd);
create index if not exists listings_last_seen_idx on listings (last_seen_at desc);
create index if not exists listings_specs_idx on listings (ram_gb, storage_gb, chip);

-- Registro de notificaciones = base del anti-spam. No depende de `listings` (que no se persiste):
-- cada artículo se identifica por (rule_id, external_id = "{productId}:{grado}").
-- El "último precio notificado" es el price_usd de la última fila con status = 'sent'.
-- Bases creadas con una versión anterior de este archivo: aplicar db/migrations/001_alert_logs_antispam.sql.
create table if not exists alert_logs (
  id               uuid primary key default gen_random_uuid(),
  rule_id          uuid not null references alert_rules(id) on delete cascade,
  external_id      text,
  title            text,
  url              text,
  condition        text,
  cosmetic_note    text,
  price_usd        numeric(10,2) not null,
  max_price_usd    numeric(10,2) not null,
  channel          text not null default 'telegram',
  status           text not null default 'sent' check (status in ('sent','failed')),
  error            text,
  sent_at          timestamptz not null default now()
);
create index if not exists alert_logs_rule_sent_idx on alert_logs (rule_id, sent_at desc);
create index if not exists alert_logs_antispam_idx on alert_logs (rule_id, external_id, sent_at desc) where status = 'sent';

create or replace function set_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

drop trigger if exists alert_rules_updated on alert_rules;
create trigger alert_rules_updated before update on alert_rules for each row execute function set_updated_at();
drop trigger if exists listings_updated on listings;
create trigger listings_updated before update on listings for each row execute function set_updated_at();
