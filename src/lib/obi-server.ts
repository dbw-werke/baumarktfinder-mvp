import { resolve } from "node:path";
import { createObiLookup, selectObiOffer } from "../../scripts/shop-reader/obi-lookup.mjs";
import { obiSupabaseStorage } from "../../scripts/shop-reader/obi-storage.mjs";
import { buildStandard, chooseNormalizedProduct } from "../../scripts/shop-reader/product-standardizer.mjs";
import manual from "../data/manual-prices.json";
import automatic from "../data/verified-catalog-snapshot.json";
import generic from "../data/obi-verified-products.json";
import { getCatalogSnapshot } from "../services/catalogSnapshot";
import { validateStorePrice, type StorePrice } from "../services/prices";
import { validateObiOffer } from "./obi-offer";
import { bundledMaterialCatalog } from "../services/materialSuggestions";
import { resolveMvpPreferredMaterial } from "./toomIntent";
import { selectChainOffer } from "./productComparison";
import { getMaterialGroupKey } from "./productCompatibility.mjs";

const sourceRows = [...manual.prices, ...automatic.prices] as Record<string, unknown>[];
export const obiSeedProducts = [...getCatalogSnapshot(["obi"]).map(row => ({
  name: row.product_name, url: row.product_url, price: row.price, currency: row.currency,
  priceBasis: "package", priceSource: row.source === "manual" ? "manual-admin-verification" : "json-ld-offer",
  observedSpecs: sourceRows.find(item => item.product_url === row.product_url && item.checked_at === row.checked_at)?.observed_specs ?? {},
  packageQuantity: row.package_quantity, baseUnit: row.unit,
  retrievedAt: row.checked_at, availability: row.availability, declaredUnitPrice: row.unit_price,
})), ...generic.products];
// Node runtime only. A persistent volume can be configured without a new material schema.
const service = createObiLookup({ seedProducts: obiSeedProducts, readOnly: true,
  ...obiSupabaseStorage(),
  cacheFile: resolve(/* turbopackIgnore: true */ process.env.OBI_CACHE_PATH || "work/obi-query-cache.json"),
  logger: report => console.info("OBI_LOOKUP", JSON.stringify(report)),
});
export async function lookupObi(query: string) {
  const catalog = bundledMaterialCatalog();
  const material = resolveMvpPreferredMaterial(catalog, query);
  const result = await service.lookup(material?.name ?? query);
  let offer = validateObiOffer(result.offer);
  if (material) {
    const group = getMaterialGroupKey(material);
    const offers: StorePrice[] = getCatalogSnapshot(["obi"]);
    // Canonical searches must rank every verified cached SKU by the same material-group
    // rules, not let the generic lookup's preferred pack override the cheapest base price.
    const products = result.products.flatMap(raw => {
      const checked = selectObiOffer(typeof raw.name === "string" ? raw.name : "", [raw]);
      if (!checked.offer || !checked.product) return [];
      const product = checked.product as Record<string, unknown>;
      return [{ ...product, originalPriceSource: product.priceSource,
        priceSource: product.priceSource === "obi-rendered-product" ? "retailer-product-state" : product.priceSource }];
    });
    for (const { material: actual } of catalog) {
      if (!group || getMaterialGroupKey(actual) !== group) continue;
      const standard = buildStandard(actual);
      if (!standard) continue;
      for (const candidate of products) {
        const product = chooseNormalizedProduct([candidate], standard);
        if (!product) continue;
        const price = validateStorePrice({ material_id: actual.id, store_id: "obi", product_name: product.name, product_url: product.url,
          price: product.price, unit_price: null, package_quantity: product.packageQuantity, unit: product.unit,
          currency: "EUR", checked_at: product.retrievedAt, source: candidate.originalPriceSource === "manual-admin-verification" ? "manual" : "automatic",
          verified: true, price_scope: "chain", availability: product.availability ?? null }, actual.id, ["obi"]);
        if (price) offers.push(price);
      }
    }
    const selected = selectChainOffer(material, offers, catalog.map(row => row.material), "obi");
    offer = selected.price ? validateObiOffer({ ...selected.price, actual_size: selected.actualSpecification,
      family: material.product_family, match_score: 100 }) : null;
  }
  return { offer, normalizedQuery: result.normalizedQuery,
    cacheStatus: result.cacheStatus, warning: result.warning };
}
