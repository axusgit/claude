// Schema applied idempotently at startup.
// item       = current state of one monitored thing (a PRTG sensor, a backup job...)
// item_event = status changes over time (history / flapping)
// collector  = one source of items, with its last successful run
// ack        = "known, working on it": hides an issue from the alarm count
// mute       = "do not monitor" rules (see mutes.ts)
// kv         = small persistent flags (last digest date)
export const SCHEMA_SQL = `
create table if not exists collector (
  name           text primary key,
  label          text not null,
  kind           text not null,               -- pull | push
  expected_sec   integer not null,            -- how often it should report
  last_run       timestamptz,
  last_ok        timestamptz,
  last_error     text,
  last_error_at  timestamptz,
  item_count     integer not null default 0,
  note           text
);

create table if not exists item (
  id             text primary key,            -- <collector>:<key>
  collector      text not null references collector(name) on delete cascade,
  client         text not null,
  category       text not null,               -- network | backups | cloud | phones | apps | monitoring
  system         text not null,               -- PRTG, Veeam VSPC, Meraki...
  name           text not null,
  status         text not null,               -- ok | warn | crit | unknown
  summary        text not null default '',
  link           text,
  detail         jsonb,
  first_seen     timestamptz not null default now(),
  status_since   timestamptz not null default now(),
  last_seen      timestamptz not null default now()
);
create index if not exists idx_item_collector on item (collector);
-- sources that exist in code but have no credentials yet (shown as "Not set up")
alter table collector add column if not exists enabled boolean not null default true;
alter table collector add column if not exists setup_note text;
create index if not exists idx_item_status on item (status);

create table if not exists item_event (
  id          bigserial primary key,
  item_id     text not null,
  at          timestamptz not null default now(),
  old_status  text,
  new_status  text not null,
  summary     text not null default ''
);
create index if not exists idx_item_event_item on item_event (item_id, at desc);
create index if not exists idx_item_event_at on item_event (at);

create table if not exists ack (
  item_id     text primary key,
  status      text not null,                  -- status when acknowledged
  note        text not null default '',
  by_email    text not null,
  by_name     text not null default '',
  at          timestamptz not null default now()
);

create table if not exists mute (
  id             bigserial primary key,
  pattern        text not null,               -- matches item names containing it (case-insensitive)
  note           text not null default '',
  mode           text not null default 'always',  -- always | hours
  start_hm       text,                        -- hours mode: monitored window start, ET "07:00"
  end_hm         text,
  weekdays_only  boolean not null default false,
  by_email       text not null,
  by_name        text not null default '',
  at             timestamptz not null default now()
);

-- (12/23) replaced by reading open Service Desk tickets directly (asd.ts)
drop table if exists ticket_link;

-- alert emails read from the AMS mailbox (collectors/mail.ts), kept 30 days
create table if not exists mail_event (
  msg_id   text primary key,
  at       timestamptz not null,
  source   text not null,
  kind     text not null,
  key      text not null,
  client   text not null,
  data     jsonb not null default '{}'
);
create index if not exists idx_mail_event_at on mail_event (at);

-- issue groups already pushed to ntfy (notify.ts)
create table if not exists notify_open (
  key          text primary key,
  label        text not null,
  status       text not null,
  sent_at      timestamptz not null,
  clear_since  timestamptz
);

-- WAN public IP changes pushed to PRTG (wanip.ts)
create table if not exists wan_ip_change (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  client     text not null,
  device     text not null,
  iface      text not null,
  sensor_id  integer not null,
  device_id  integer not null,
  old_ip     text not null,
  new_ip     text not null,
  ok         boolean not null,
  error      text
);

create table if not exists kv (
  k text primary key,
  v text not null
);
`;
