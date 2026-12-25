// Normalize the many spellings of a client across systems to one display name.
// Matching is case-insensitive on the whole token or a name prefix. Anything not
// listed is shown as-is (upper-cased), so a new client still appears.
const RULES: Array<[RegExp, string]> = [
  [/^(axus|axuspbx1|axus office.*|axus website|axus lab.*|3cx|veeam|azure useast2)$/i, "Axus"],
  [/^(pchg|premier( community healthcare)?)$/i, "PCHG"],
  [/^(pchc|providence)$/i, "PCHC"],
  [/^(bcom|bcfhc|broward)$/i, "BCOM"],
  // Beacon Veterinary = Beacon ER = BEAER (one client, Andy 12/24)
  [/^(beacon|beacon vet(erinary)?|beacon ?er|beaer)$/i, "Beacon"],
  [/^(obfh|obfh - orange blossom|orange blossom)$/i, "OBFH"],
  [/^(chc|camillus|camillus health( concern)?)$/i, "Camillus"],
  [/^(chnwf)$/i, "CHNWF"],
  [/^(gchi)$/i, "GCHI"],
  [/^(hscmd)$/i, "HSCMD"],
  [/^(fchc)$/i, "FCHC"],
  [/^(arms)$/i, "ARMS"],
  [/^(eu|empower-?u)$/i, "Empower U"],
  [/^(eso|elite spine.*)$/i, "ESO"],
  [/^(rbw|rbw logistics)$/i, "RBW"],
  [/^(gtvdds)$/i, "GTVDDS"],
  [/^(teledent)$/i, "Teledent"],
  [/^(jtchs|hcn)$/i, "JTCHS"],
  [/^(chcp|evara( health)?)$/i, "Evara Health"],
];

const KNOWN = new Set(RULES.map(([, n]) => n));

// True when the name is a known client other than Axus itself.
export function isClientSpecific(name: string): boolean {
  return name !== "Axus" && KNOWN.has(name);
}

export function clientName(raw: string | null | undefined): string {
  const s = (raw ?? "").trim();
  if (!s) return "Axus";
  for (const [re, name] of RULES) if (re.test(s)) return name;
  return s.toUpperCase();
}

// Lightsail / Azure resource names: "pchg-3cx-va" → PCHG, "axus-hub01" → Axus,
// "PCHG-AZUAXUS-FW01" → PCHG, "axususeast2srv1" → Axus.
export function clientFromResource(name: string): string {
  const n = name.toLowerCase();
  if (n.startsWith("axus")) return "Axus";
  const first = n.split(/[-_]/)[0];
  if (first === "empower") return "Empower U";
  const direct = clientName(first);
  if (direct !== first.toUpperCase()) return direct;
  // Run-together names like "pchgsrv02" / "pchgdns2": match a known client prefix.
  const hit = PREFIXES.find((p) => n.startsWith(p));
  return hit ? clientName(hit) : direct;
}

const PREFIXES = ["pchg", "pchc", "bcom", "obfh", "beacon", "chnwf", "gchi", "hscmd", "fchc", "arms", "gtvdds", "beaer", "teledent", "jtchs", "rbw", "eso"];
