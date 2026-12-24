// Identity from the Authentik forward-auth headers (same contract as libs/auth).
// AMS is Axus-staff only: app-ams (or authentik Admins) may use it.
import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";

export interface Identity {
  email: string;
  name: string;
  groups: string[];
}

function header(req: FastifyRequest, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function splitGroups(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(/[|,]/)
    .map((g) => g.trim())
    .filter(Boolean);
}

export function getIdentity(req: FastifyRequest): Identity | null {
  const email = header(req, "x-authentik-email");
  if (!email) {
    if (config.dev.email) {
      return { email: config.dev.email, name: config.dev.name, groups: splitGroups(config.dev.groups) };
    }
    return null;
  }
  return {
    email: email.toLowerCase(),
    name: header(req, "x-authentik-name") ?? email,
    groups: splitGroups(header(req, "x-authentik-groups")),
  };
}

export function requireStaff(req: FastifyRequest, reply: FastifyReply): Identity | null {
  const id = getIdentity(req);
  const ok = id && (id.groups.includes("app-ams") || id.groups.includes("ams-role-admin") || id.groups.includes("authentik Admins"));
  if (!ok) {
    reply.code(403).send({ error: "Forbidden" });
    return null;
  }
  return id;
}
