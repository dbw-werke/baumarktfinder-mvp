import definitions from "../../supabase/canonical-materials.json";
import snapshot from "../data/verified-catalog-snapshot.json";
import manual from "../data/manual-prices.json";
import type { BaseUnit } from "../services/materialSuggestions";
import { getPriceFreshness, validateStorePrice, type StorePrice } from "../services/prices";
import { getMaterialGroupKey, getVariantDistance, hasComparableSpecification, productPurposeConflict } from "./productCompatibility.mjs";

export { getVariantDistance } from "./productCompatibility.mjs";

export type CanonicalMaterial = {
  slug?: string;
  id: string;
  name: string;
  product_family: string;
  brand: string | null;
  base_unit: BaseUnit;
  package_quantity: number;
  specs: Record<string, unknown>;
  active?: boolean;
  canonical_version: number;
};
export type ChainOfferSelection = {
  price?: StorePrice;
  match: "exact" | "alternative" | "group" | "unavailable";
  actualSpecification: string | null;
  preferredSpecification: string;
  explanation: string;
  specificationWarning?: string;
  requestedProduct?: boolean;
};

// These retail packs are offers, never extra choices in the material selector.
const bauhausPacks = manual.bauhaus_variants.map(({ material, target_slug, warning }) => ({
  material: { ...material, base_unit: material.base_unit as BaseUnit,
    id: (manual.canonical_material_ids as Record<string, string>)[material.slug] },
  targetGroup: getMaterialGroupKey(definitions.find(row => row.slug === target_slug)),
  warning,
}));

/** One existing option per group; retain an explicit selection and all offer metadata. */
export function getMaterialGroupOptions<T extends CanonicalMaterial>(materials: readonly T[], selectedId?: string): T[] {
  const groups = new Map<string, T>();
  for (const material of materials) {
    const key = getMaterialGroupKey(material);
    if (key && (!groups.has(key) || material.id === selectedId)) groups.set(key, material);
  }
  return [...groups.values()];
}

/** Canonical definitions and their seed IDs only; this does not generate offers. */
export function getCanonicalComparisonCatalog(): CanonicalMaterial[] {
  const ids: Record<string, string> = snapshot.canonical_material_ids;
  return definitions.flatMap((definition) => {
    const id = ids[definition.slug];
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return [];
    return [{ ...definition, id, active: true, base_unit: definition.base_unit as BaseUnit }];
  });
}

const number = (value: number) => value.toLocaleString("de-DE", { maximumFractionDigits: 6, useGrouping: false });
export function formatMaterialSpecification(material: CanonicalMaterial): string {
  const quantity = material.package_quantity, specs = material.specs;
  const numeric = (key: string) => typeof specs[key] === "number" && Number.isFinite(specs[key]) && specs[key] > 0 ? specs[key] as number : undefined;
  const parts: string[] = [];
  const pieces = numeric("pieces") ?? 1;
  if (pieces > 1 && material.base_unit !== "piece") parts.push(`${number(pieces)} Stück`);
  const length = numeric("length_mm"), width = numeric("width_mm"), thickness = numeric("thickness_mm"), height = numeric("height_mm"), diameter = numeric("diameter_mm");
  if (material.product_family === "schleifpapier" && diameter) {
    parts.push(`Ø ${number(diameter)} mm`);
  } else if (length) {
    const dimensions = diameter ? [diameter, length] : width ? [thickness ?? height, width, length].filter((value): value is number => value !== undefined) : [length];
    parts.push(`${dimensions.map(number).join(" × ")} mm`);
  }
  const unit = material.base_unit === "piece" ? "Stück" : material.base_unit === "m2" ? "m²" : material.base_unit;
  parts.push(material.base_unit === "l" && quantity < 1 ? `${number(quantity * 1000)} ml` : `${number(quantity)} ${unit}`);
  if (pieces > 1 && material.base_unit !== "piece") parts[parts.length - 1] += " gesamt";
  if (material.product_family === "dampfbremse") parts.push(numeric("sd_m") ? `sd ${number(numeric("sd_m")!)} m`
    : `sd ${number(numeric("sd_min_m")!)}–${number(numeric("sd_max_m")!)} m · feuchtevariabel`);
  if (Array.isArray(specs.grits)) parts.push(`K${specs.grits.join("/")}`);
  return parts.join(" · ");
}

/**
 * Select independently for each nearby branch using its chain ID. Chain observations
 * are reusable across branches; they never establish stock at a physical branch.
 * Without chainId, callers must supply offers from one chain only.
 */
export function selectChainOffer(target: CanonicalMaterial, offers: readonly StorePrice[], catalogMeta: readonly CanonicalMaterial[], chainId?: string): ChainOfferSelection {
  const preferredSpecification = formatMaterialSpecification(target);
  const unavailable: ChainOfferSelection = { match: "unavailable", actualSpecification: null, preferredSpecification,
    explanation: "Kein geprüftes Angebot für diese Materialauswahl" };
  const targetGroup = getMaterialGroupKey(target);
  if (!targetGroup) return unavailable;
  const chains = new Set(offers.map((offer) => offer.store_id));
  const chain = chainId ?? (chains.size === 1 ? [...chains][0] : undefined);
  if (!chain) return unavailable;

  const byId = new Map<string, CanonicalMaterial>();
  const duplicateIds = new Set<string>();
  for (const material of catalogMeta) {
    if (byId.has(material.id)) duplicateIds.add(material.id);
    byId.set(material.id, material);
  }
  for (const id of duplicateIds) byId.delete(id);
  if (chain === "bauhaus") for (const { material } of bauhausPacks) byId.set(material.id, material);
  const preferred = byId.get(target.id);
  if (!preferred || target.canonical_version !== preferred.canonical_version
    || getMaterialGroupKey(preferred) !== targetGroup || getVariantDistance(target, preferred) !== 0) return unavailable;

  const latest = new Map<string, StorePrice>();
  for (const offer of offers) {
    const material = byId.get(offer.material_id);
    if (!material || !hasComparableSpecification(material) || offer.store_id !== chain
      || ("verified" in offer && offer.verified !== true)
      || productPurposeConflict(target, offer)
      || offer.unit !== material.base_unit || Math.abs(offer.package_quantity - material.package_quantity) > Math.max(1e-8, material.package_quantity * 1e-8)) continue;
    // StorePrice is an already verified service result; validate its transport fields again.
    const price = validateStorePrice({ ...offer, verified: true }, material.id, [chain]);
    if (!price) continue;
    const url = new URL(price.product_url);
    const key = `${material.id}:${url.origin}${url.pathname.replace(/\/$/, "")}`;
    const previous = latest.get(key);
    // Never allow an older cheap price to compete with a later observation of the same article.
    if (!previous || Date.parse(price.checked_at) > Date.parse(previous.checked_at)
      || (price.checked_at === previous.checked_at && price.price > previous.price)) latest.set(key, price);
  }
  const freshnessOrder = { fresh: 0, cached: 0, stale: 1 };
  const now = Date.now();
  const candidates = [...latest.values()].flatMap<{ price: StorePrice; material: CanonicalMaterial; warning: string | null }>((price) => {
    const material = byId.get(price.material_id)!;
    if (/^(?:OutOfStock|Discontinued|SoldOut)$/i.test((price.availability ?? "").split("/").pop()!)) return [];
    if (chain === "bauhaus") {
      const pack = bauhausPacks.find(row => row.material.id === material.id);
      if (pack?.warning && pack.targetGroup === targetGroup) return [{ price, material, warning: pack.warning }];
      // The submitted 125 mm hanger is explicitly for CD60/27. The two
      // existing search aliases must also find the same 100-piece carton.
      if (material.slug === "bauhaus-25590054-v1" && preferred.slug === "direktabhaenger-cd-125-1-v1")
        return [{ price, material, warning: null }];
      if (preferred.slug === "rigips-vario-25kg-v1" && material.slug === "knauf-uniflott-25kg-v1"
        && /\/p\/13873894\/?$/.test(price.product_url)) return [{ price, material, warning: null }];
    }
    // Legacy CD-hanger metadata omitted the section. The user's verified TOOM SKU
    // remains the same product when the hourly reader returns its shorter title.
    // Evidence: docs/evidence/profiles-bands-hangers-20261017.json (3153733).
    const verifiedToomHanger = chain === "toom" && material.specs.length_mm === 125 && material.package_quantity === 1
      && /\/p\/direktabhaenger-fuer-cd-profile\/3153733\/?$/.test(price.product_url)
      && /Direktabhänger für CD-Profile/i.test(price.product_name)
      && !/Nonius|\b(?:CW|UW|UD)\b|\bCD\s*(?!60\b)\d/i.test(price.product_name);
    const confirmedCdSection = preferred.product_family === "direktabhaenger" && material.product_family === "direktabhaenger"
      && preferred.specs.profile === "cd60/27" && material.specs.profile === "cd"
      && (/\bcd(?:[ -]?profil[e]?)?\s*60\s*(?:mm)?\s*\/\s*27\s*(?:mm)?\b/i.test(price.product_name) || verifiedToomHanger);
    const comparable = confirmedCdSection ? { ...material, specs: { ...material.specs, profile: "cd60/27" } } : material;
    return getMaterialGroupKey(comparable) === targetGroup ? [{ price, material, warning: null }] : [];
  }).sort((left, right) => freshnessOrder[getPriceFreshness(left.price.checked_at, now)] - freshnessOrder[getPriceFreshness(right.price.checked_at, now)]
    || Number(Boolean(left.warning)) - Number(Boolean(right.warning))
    // Compare unrounded base prices; rounded display values must not select the wrong pack.
    || left.price.price / left.price.package_quantity - right.price.price / right.price.package_quantity
    || Date.parse(right.price.checked_at) - Date.parse(left.price.checked_at)
    || left.price.price - right.price.price || left.price.product_url.localeCompare(right.price.product_url));
  const selected = candidates[0];
  return selected ? { price: selected.price, match: selected.warning ? "alternative" : "group",
    ...(selected.warning ? { specificationWarning: selected.warning } : {}),
    actualSpecification: formatMaterialSpecification(selected.material), preferredSpecification,
    explanation: selected.warning ?? "Günstigster Grundpreis der Materialgruppe" } : unavailable;
}
