// Central config, all from env (with dev defaults). AMS only READS from source
// systems: every collector makes GET/list calls, never writes.
const env = process.env;

function list(v: string | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export const config = {
  port: Number(env.PORT ?? 8000),
  databaseUrl: env.DATABASE_URL ?? "postgresql://axus:axus@localhost:5432/ams",
  publicBaseUrl: env.PUBLIC_BASE_URL ?? "https://ams.axustechnologies.com",
  // Service Desk DB, read-only role ams_ro (open tickets related to issues, asd.ts).
  supportDbUrl: env.AMS_SUPPORT_DB_URL ?? "",
  frontendDir: env.FRONTEND_DIR ?? "public",
  // Set COLLECTORS_ENABLED=0 to run the API/UI without polling (local dev).
  collectorsEnabled: env.COLLECTORS_ENABLED !== "0",
  timezone: "America/New_York",

  // Push collectors (relays on other boxes) authenticate with a per-relay token:
  // AMS_INGEST_TOKENS="meraki:<token>,veeam-vspc:<token>,veeam-vcc:<token>"
  ingestTokens: Object.fromEntries(
    list(env.AMS_INGEST_TOKENS).map((pair) => {
      const i = pair.indexOf(":");
      return [pair.slice(0, i), pair.slice(i + 1)];
    }),
  ) as Record<string, string>,

  prtg: {
    url: env.PRTG_URL ?? "https://20.115.69.159",
    token: env.PRTG_API_TOKEN ?? "",
    // Only for wanip.ts (change a device's host). Read-only keys get HTTP 400 there.
    writeToken: env.PRTG_WRITE_TOKEN ?? "",
  },
  aws: {
    region: env.AWS_REGION ?? "us-east-1",
    accessKeyId: env.AMS_AWS_ACCESS_KEY_ID ?? "",
    secretAccessKey: env.AMS_AWS_SECRET_ACCESS_KEY ?? "",
  },
  azure: {
    tenantId: env.AZURE_TENANT_ID ?? "",
    clientId: env.AZURE_CLIENT_ID ?? "",
    clientSecret: env.AZURE_CLIENT_SECRET ?? "",
    subscriptions: list(env.AZURE_SUBSCRIPTIONS),
  },
  // Alert emails (3CX, client Azure backup alerts, FortiGate) arrive at noc@; AMS
  // reads its own member mailbox of that group with a Graph app limited by
  // Exchange to Mail.Read on that mailbox only.
  mailIngest: {
    mailbox: env.AMS_MAIL_MAILBOX ?? "ams@axustechnologies.com",
    tenantId: env.AMS_GRAPH_TENANT_ID ?? env.AZURE_TENANT_ID ?? "",
    clientId: env.AMS_GRAPH_CLIENT_ID ?? "",
    clientSecret: env.AMS_GRAPH_CLIENT_SECRET ?? "",
  },
  // Day alerts (notify.ts) → the Axus ntfy server, topic Andy's phone follows.
  ntfy: {
    url: env.AMS_NTFY_URL ?? "http://ntfy",
    topic: env.AMS_NTFY_TOPIC ?? "",
  },
  web: {
    // Hostnames served by this box's Traefik. The box can't reach its own public
    // IP (hairpin), so checks for these connect to the Traefik container instead.
    localHosts: list(env.AMS_LOCAL_HOSTS),
    localTarget: env.AMS_LOCAL_TARGET ?? "traefik",
  },

  mail: {
    host: env.SMTP_HOST ?? "",
    port: Number(env.SMTP_PORT ?? 587),
    user: env.SMTP_USER ?? "",
    pass: env.SMTP_PASS ?? "",
    from: env.MAIL_FROM ?? "Axus Monitoring <no-reply@axustechnologies.com>",
    sender: env.MAIL_SENDER ?? env.SMTP_USER ?? "support@axustechnologies.com",
    digestTo: list(env.AMS_DIGEST_TO ?? "acarr@axustechnologies.com"),
    // Local time (ET) the morning digest goes out, "HH:MM".
    digestAt: env.AMS_DIGEST_AT ?? "06:00",
  },

  dev: {
    email: env.DEV_USER_EMAIL,
    name: env.DEV_USER_NAME ?? "Dev User",
    groups: env.DEV_USER_GROUPS ?? "app-ams",
  },
} as const;
