-- Migración 001 — anti-spam de alertas sin depender de la tabla `listings`.
-- ESTADO: LISTA PARA APLICAR, NO APLICADA. Requiere confirmación explícita del usuario.
-- Aplicar con: npm run db:migrate -- db/migrations/001_alert_logs_antispam.sql   (usa DATABASE_URL_UNPOOLED, en transacción)
--
-- Contexto: Neon persiste solo `alert_rules`; los artículos no se guardan. Para no repetir alertas se identifica cada
-- artículo por (rule_id, external_id = "{productId}:{grado}") y el anti-spam consulta el último precio notificado
-- en `alert_logs` (última fila con status = 'sent').
--
-- Precondición verificada al escribir esto: `alert_logs` tiene 0 filas (no se envió ninguna alerta), por lo que
-- eliminar `listing_id` no pierde datos. Idempotente: se puede ejecutar más de una vez.

alter table alert_logs add column if not exists external_id   text;           -- "{productId}:{grado}" (ej. e3361f3d-...:12)
alter table alert_logs add column if not exists title         text;
alter table alert_logs add column if not exists url           text;
alter table alert_logs add column if not exists condition     text;
alter table alert_logs add column if not exists cosmetic_note text;

-- `listing_id` ya no se usa (no hay catálogo de listings). Borrar la columna elimina también su FK e índice.
drop index if exists alert_logs_listing_idx;
alter table alert_logs drop column if exists listing_id;

-- Búsqueda anti-spam: último precio notificado de un artículo en una regla.
create index if not exists alert_logs_antispam_idx on alert_logs (rule_id, external_id, sent_at desc) where status = 'sent';
