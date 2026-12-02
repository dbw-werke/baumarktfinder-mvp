import { supabase } from "../lib/supabase";
import { isChainId, type ChainId } from "../lib/stores";
import { storeProductKey, validateStorePrice, type StorePrice } from "./prices";
import { getCatalogSnapshot } from "./catalogSnapshot";

export type StoreCatalogResult = { offers: StorePrice[]; error: string | null };
export type GroupedCatalogOffers = Map<ChainId, Map<string, StorePrice>>;

const PAGE_SIZE = 250;
const MAX_ROWS = 2000;
const COLUMNS = "material_id,store_id,product_name,product_url,price,unit_price,unit,package_quantity,currency,checked_at,source,price_scope,availability,verified";

/** Preserve every actual article; only newer observations of the same article replace it. */
export function groupCatalogOffers(offers: readonly StorePrice[]): GroupedCatalogOffers {
  const grouped: GroupedCatalogOffers = new Map();
  for (const offer of offers) {
    if (!offer || !isChainId(offer.store_id) || typeof offer.material_id !== "string" || !offer.material_id.trim()) continue;
    // StorePrice is the verified loader's output type and intentionally has no raw `verified` flag.
    // Recheck values here, but reject an explicitly unverified raw row if a caller passes one.
    if ("verified" in offer && offer.verified !== true) continue;
    const valid = validateStorePrice({ ...offer, verified: true }, offer.material_id, [offer.store_id]);
    if (!valid) continue;
    const materials = grouped.get(offer.store_id) ?? new Map<string, StorePrice>();
    const key = storeProductKey(valid), previous = materials.get(key);
    if (!previous || Date.parse(valid.checked_at) > Date.parse(previous.checked_at)
      || (valid.checked_at === previous.checked_at && valid.price >= previous.price)) materials.set(key, valid);
    grouped.set(offer.store_id, materials);
  }
  return grouped;
}

function flatten(grouped: GroupedCatalogOffers): StorePrice[] {
  return [...grouped.values()].flatMap((materials) => [...materials.values()]);
}

export function mergeCatalogSources(chains: ChainId[], databaseOffers: StorePrice[], localOffers: readonly StorePrice[], message: string | null): StoreCatalogResult {
  // Keep different products and packs available for the group price comparison.
  const offers = flatten(groupCatalogOffers([...databaseOffers, ...localOffers.filter((offer) => chains.includes(offer.store_id as ChainId))])).slice(0, MAX_ROWS);
  const usedSnapshot = offers.some((offer) => !databaseOffers.some((database) => database.material_id === offer.material_id && database.store_id === offer.store_id && database.checked_at === offer.checked_at));
  return { offers, error: message && usedSnapshot
    ? `${message} Zuvor geprüfte, gespeicherte Preisbeobachtungen ergänzen den Katalog; das ursprüngliche Prüfdatum bleibt sichtbar.`
    : message };
}

/** The hourly worker writes this cache; customer searches only read its verified observations. */
async function fetchUpdatedToomPrices(fetcher: typeof fetch | null): Promise<StorePrice[]> {
  if (!fetcher) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetcher("/api/toom/prices", { cache: "no-store", signal: controller.signal });
    if (!response.ok) return [];
    const data: unknown = await response.json();
    if (!data || typeof data !== "object" || !("prices" in data) || !Array.isArray(data.prices) || data.prices.length > MAX_ROWS) return [];
    return data.prices.flatMap((row: unknown) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return [];
      const record = row as Record<string, unknown>;
      if (typeof record.material_id !== "string" || !record.material_id.trim()) return [];
      const valid = validateStorePrice(record, record.material_id, ["toom"]);
      return valid ? [valid] : [];
    });
  } catch { return []; }
  finally { clearTimeout(timeout); }
}

/** Read only verified prices for nearby chains. Optional clients keep tests isolated from the network. */
export async function fetchStoreCatalog(storeIds: string[], client = supabase, localOffers?: readonly StorePrice[],
  runtimeFetcher: typeof fetch | null = typeof window === "undefined" ? null : fetch): Promise<StoreCatalogResult> {
  const chains = [...new Set(storeIds)].filter(isChainId);
  if (!chains.length) return { offers: [], error: null };
  const saved = localOffers ?? getCatalogSnapshot(chains);
  const updated = chains.includes("toom") ? fetchUpdatedToomPrices(runtimeFetcher) : Promise.resolve([]);
  if (!client) return mergeCatalogSources(chains, [], [...await updated, ...saved], "Der Produktkatalog ist noch nicht mit der Preisdatenbank verbunden.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const offers: StorePrice[] = [];
  const result = async (error: string | null): Promise<StoreCatalogResult> => mergeCatalogSources(chains, offers, [...await updated, ...saved], error);
  try {
    // A final one-row probe distinguishes a full 2000-row catalogue from an actual truncation.
    for (let offset = 0; offset <= MAX_ROWS; offset += PAGE_SIZE) {
      const end = offset === MAX_ROWS ? MAX_ROWS : Math.min(offset + PAGE_SIZE, MAX_ROWS) - 1;
      const page = await client.from("verified_store_prices").select(COLUMNS)
        .in("store_id", chains).eq("verified", true)
        .order("material_id").order("store_id").range(offset, end).abortSignal(controller.signal);
      if (page.error) throw page.error;
      const rows = page.data ?? [];
      if (!Array.isArray(rows) || rows.length > end - offset + 1) throw new Error("Invalid catalogue page");
      if (offset === MAX_ROWS) {
        return result(rows.length ? "Der Katalog zeigt die ersten 2.000 Einträge. Weitere Produkte sind vorhanden." : null);
      }
      for (const row of rows) {
        if (!row || typeof row.material_id !== "string" || !row.material_id.trim()) continue;
        const offer = validateStorePrice(row, row.material_id, chains);
        if (offer) offers.push(offer);
      }
      if (rows.length < PAGE_SIZE) return result(null);
    }
    return result(null);
  } catch {
    return result(offers.length
      ? "Der Produktkatalog konnte nur teilweise geladen werden. Bereits geprüfte Angebote bleiben sichtbar."
      : "Der Produktkatalog konnte nicht geladen werden. Die gefundenen Märkte bleiben verfügbar.");
  } finally { clearTimeout(timeout); }
}
