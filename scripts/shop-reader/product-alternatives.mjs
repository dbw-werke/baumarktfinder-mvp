import { getMaterialGroupKey, getVariantDistance } from "../../src/lib/productCompatibility.mjs";
import { getMaterialSearchTerms } from "../../src/lib/materialSearch.mjs";
import { buildStandard, normalizeProductPrice, getProductRejectionReason, evaluateProductMatch } from "./product-standardizer.mjs";

const MAX_AUTOMATIC_QUERIES = 4;

/** One discovery target per technical material group; stored package definitions stay intact. */
export function groupCanonicalMaterials(materials) {
  const groups = new Map();
  for (const material of materials) {
    const key = getMaterialGroupKey(material) ?? `unsupported:${material.id ?? material.slug}`;
    if (!groups.has(key)) groups.set(key, material);
  }
  return [...groups.values()];
}

/** Alternatives are complete canonical definitions, never rewritten preferred specifications. */
export function rankCanonicalVariants(preferred, catalog = []) {
  const seen = new Set([preferred.id]);
  const group = getMaterialGroupKey(preferred);
  if (!group) return [];
  return catalog.flatMap((material) => {
    if (!material?.id || seen.has(material.id) || !buildStandard(material)) return [];
    seen.add(material.id);
    if (getMaterialGroupKey(material) !== group) return [];
    return [{ material, distance: getVariantDistance(preferred, material) ?? 0 }];
  }).sort((a, b) => a.distance - b.distance || a.material.id.localeCompare(b.material.id));
}

/**
 * Refresh known packages within one technical group, then discover the group only if needed.
 * Every discovered product still passes the strict actual variant matcher and package-price check.
 * A blocked source stops immediately; prior valid observations survive with the failure recorded.
 */
export async function findStoreProduct(preferred, { storeId, repository, reader, canonicalMaterials = [], candidateUrls = [], candidateUrlsByMaterial = {} }) {
  const choices = [{ material: preferred, distance: 0 }, ...rankCanonicalVariants(preferred, canonicalMaterials)];
  const products = [], errors = [], attempts = [];
  // Scope this cache to one refresh. Different declared sizes often have the
  // same short search term; their specifications still get checked separately.
  const automaticResults = new Map(), directResults = new Map();
  let collectionFailed = false;
  function retainFailure(error) {
    collectionFailed = true;
    const code = error.code || "collection-error";
    if (!errors.some(row => row.code === code)) errors.push({ code });
  }
  async function collect(material, standard, query, options) {
    const attempt = { material_id: material.id, canonical_slug: material.slug, search_term: query, discovery: options.mappedUrl ? "mapping" : "automatic", reader_products_found: 0, products: [], rejection_reason: null };
    attempts.push(attempt);
    try {
      const result = await reader.searchShop(storeId, query, options);
      attempt.discovery = result.discovery || attempt.discovery;
      attempt.reader_products_found = result.products?.length || 0;
      attempt.products = (result.products || []).map((product) => {
        const match = evaluateProductMatch(product, buildStandard(preferred));
        const rejection = getProductRejectionReason(product, standard);
        return { store: storeId, name: product.name, url: product.url, price: product.price,
          price_basis: product.priceBasis ?? null, detected_family: match.detectedFamily, requested_family: match.requestedFamily,
          hard_exclusion: match.hardExclusion, requested_specs: match.requestedSpecs, observed_specs: match.observedSpecs,
          match_score: match.score, family_match_result: match.accepted ? "ACCEPT" : "REJECT",
          result: rejection ? "REJECT" : "ACCEPT", rejection_reason: rejection };
      });
      if (!attempt.reader_products_found) attempt.rejection_reason = result.errors?.map((error) => error.code).join(",") || "no-structured-product-offer";
      products.push(...(result.products || [])); errors.push(...(result.errors || []));
      // Some adapters report access restrictions as data instead of throwing.
      // A synonym must never become a retry around a retailer's access policy.
      const blocked = result.errors?.find(error => ["blocked", "robots-disallowed", "robots-unavailable", "retry-after"].includes(error.code));
      if (blocked) throw Object.assign(new Error(blocked.code), { code: blocked.code });
      return result;
    } catch (error) {
      attempt.rejection_reason = error.code || "collection-error";
      error.collectionAttempts = attempts;
      throw error;
    }
  }
  function matches() {
    const latest = new Map();
    for (const product of products) {
      const previous = latest.get(product.url);
      if (!previous || Date.parse(product.retrievedAt) >= Date.parse(previous.retrievedAt)) latest.set(product.url, product);
    }
    return choices.flatMap(({ material, distance }) => {
      const standard = buildStandard(material);
      if (!standard) return [];
      const product = [...latest.values()].map(value => normalizeProductPrice(value, standard)).filter(Boolean)
        .sort((a, b) => a.price / a.packageQuantity - b.price / b.packageQuantity
          || Date.parse(b.retrievedAt) - Date.parse(a.retrievedAt) || String(a.url).localeCompare(String(b.url)))[0];
      return product ? [{ actualMaterial: material, preferredMaterialId: preferred.id, product,
        matchKind: material.id === preferred.id ? "exact" : "alternative", distance }] : [];
    }).sort((a, b) => a.product.price / a.product.packageQuantity - b.product.price / b.product.packageQuantity
      || Date.parse(b.product.retrievedAt) - Date.parse(a.product.retrievedAt)
      || a.actualMaterial.id.localeCompare(b.actualMaterial.id));
  }
  // Existing mappings are refreshed even when another package is cheaper. Their
  // observations retain their actual canonical IDs and are returned for storage.
  try { for (const { material } of choices) {
    const standard = buildStandard(material);
    if (!standard) continue;
    const exact = material.id === preferred.id;
    const urls = exact ? candidateUrls : (candidateUrlsByMaterial[material.slug] || candidateUrlsByMaterial[material.id] || {})[storeId] || [];
    const mappedUrl = await repository.mapping(material.id, storeId);
    if (mappedUrl || urls.length) {
      const key = JSON.stringify([mappedUrl || null, [...new Set(urls)].sort()]);
      if (!directResults.has(key)) directResults.set(key, await collect(material, standard, standard.search,
        { mappedUrl, candidateUrls: urls, allowDiscovery: false }));
      const result = directResults.get(key);
      if (result.discovery === "automatic") automaticResults.set(standard.search.toLocaleLowerCase("de"), result);
    }
  } } catch (error) { retainFailure(error); }
  let verified = matches();
  if (!verified.length && !collectionFailed) try { for (const query of getMaterialSearchTerms(preferred)) {
    const key = query.toLocaleLowerCase("de");
    if (!automaticResults.has(key)) {
      if (automaticResults.size >= MAX_AUTOMATIC_QUERIES) break;
      automaticResults.set(key, await collect(preferred, buildStandard(preferred), query, {}));
    }
    verified = matches();
    if (verified.length) break;
  } } catch (error) { retainFailure(error); verified = matches(); }
  return verified.length ? { ...verified[0], verifiedOffers: verified, attempts, errors } : { product: null, verifiedOffers: [], attempts, errors };
}
