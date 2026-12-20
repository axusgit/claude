// Central config, all from env (with sane dev defaults).
export const config = {
  port: Number(process.env.PORT ?? 8000),
  databaseUrl:
    process.env.DATABASE_URL ?? "postgresql://axus:axus@localhost:5432/aesign",
  platformDomain: process.env.PLATFORM_DOMAIN ?? "hub.axustechnologies.com",
  // Public origin for building signer links in emails.
  publicBaseUrl:
    process.env.PUBLIC_BASE_URL ?? "https://aesign.axustechnologies.com",
  // Where uploaded originals + sealed PDFs live (a mounted volume in prod).
  storageDir: process.env.STORAGE_DIR ?? "/data/aesign",
  // Built SPA to serve (relative to the backend working dir in the container).
  frontendDir: process.env.FRONTEND_DIR ?? "public",
  // Word/PDF conversion service (containerized LibreOffice). Wired in Wk3.
  gotenbergUrl: process.env.GOTENBERG_URL ?? "http://gotenberg:3000",
  // Shared bearer secret for the server-to-server /api/external routes (other
  // Axus products creating quotes headlessly). Empty = the external API is off.
  externalToken: process.env.EXTERNAL_API_TOKEN ?? "",
  // Where to POST when an On Call-originated quote is completed (signed). Empty =
  // callback off. Reuses EXTERNAL_API_TOKEN as the bearer (same shared secret).
  onCallCallbackUrl: process.env.ON_CALL_CALLBACK_URL ?? "",
  // OpenAI (ChatGPT) — powers "Draft a quote with AI" (extracts a quote from
  // uploaded emails/notes/docs). Same platform key the Service Desk uses; empty =
  // the AI quote-draft feature is off (route returns 503).
  openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  // Model for quote extraction. gpt-6.1-terra reads PDFs + images natively via the
  // Responses API; override with QUOTE_AI_MODEL.
  quoteAiModel: process.env.QUOTE_AI_MODEL ?? "gpt-6.1-terra",
  mail: {
    host: process.env.SMTP_HOST ?? "",
    port: Number(process.env.SMTP_PORT ?? 587),
    user: process.env.SMTP_USER ?? "",
    pass: process.env.SMTP_PASS ?? "",
    // What recipients SEE in the From line.
    from: process.env.MAIL_FROM ?? "Axus eSign <no-reply@axustechnologies.com>",
    // Envelope MAIL FROM / bounce address = the authenticated mailbox (support@).
    sender: process.env.MAIL_SENDER ?? process.env.SMTP_USER ?? "support@axustechnologies.com",
    // Internal inbox that receives EVERY document notification (signed / declined),
    // regardless of who created the envelope. Override with DOC_NOTIFY_EMAIL.
    notifyTo: process.env.DOC_NOTIFY_EMAIL ?? "info@axustechnologies.com",
  },
  // Dev-only identity fallback when not behind the Authentik forward-auth proxy.
  dev: {
    email: process.env.DEV_USER_EMAIL,
    name: process.env.DEV_USER_NAME ?? "Dev User",
    groups: process.env.DEV_USER_GROUPS ?? "app-aesign|aesign-role-admin",
  },
} as const;
