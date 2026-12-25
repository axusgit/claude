// Equipment that is NOT under an Axus support contract is never added to AMS:
// no item, no alert, no digest line. Applied centrally when collector results are
// stored (store.applySnapshot), so it covers every source.
//
// Andy 12/24: PCHG access points and switches are not under the support contract.
import type { ItemInput } from "./types.js";

export type Kind = "wireless" | "switch" | "camera" | "other";

export const OUT_OF_SCOPE: Array<{ client: string; kinds: Kind[]; why: string }> = [
  { client: "PCHG", kinds: ["wireless", "switch"], why: "PCHG APs and switches not under support contract (Andy 12/24)" },
];

// Meraki tells us the product type; other sources are read from the Axus device
// name CLIENT-SITE-UNIT ("PCHG-CHA-SW01", "PCHG-HHS-AP03").
export function kindOf(i: Pick<ItemInput, "name" | "detail">): Kind {
  const pt = String((i.detail as { productType?: string } | null | undefined)?.productType ?? "");
  if (pt === "wireless") return "wireless";
  if (pt === "switch") return "switch";
  if (pt === "camera") return "camera";
  if (pt) return "other";
  const device = i.name.split(" › ").map((t) => t.trim().split(/\s+/)[0]).reverse().find((t) => t.split("-").length >= 3);
  const unit = device?.split("-")[2]?.toUpperCase() ?? "";
  if (/^(AP|MR|CW)\d/.test(unit)) return "wireless";
  if (/^(SW|MS)\d/.test(unit)) return "switch";
  if (/^(CAM|MV)\d/.test(unit)) return "camera";
  return "other";
}

export function inScope(i: Pick<ItemInput, "client" | "name" | "detail">): boolean {
  const rules = OUT_OF_SCOPE.filter((r) => r.client === i.client);
  if (!rules.length) return true;
  const k = kindOf(i);
  return !rules.some((r) => r.kinds.includes(k));
}
