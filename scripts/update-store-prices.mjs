import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createShopReader, STORE_IDS, productUrl } from "./shop-reader/shops.mjs";
import { buildStandard, filterCrossStorePriceOutliers, normalize } from "./shop-reader/product-standardizer.mjs";
import { findStoreProduct, groupCanonicalMaterials } from "./shop-reader/product-alternatives.mjs";

export function createRepository(client) {
  return {
    async materials() {
      const { data, error } = await client.from("materials").select("*").eq("active", true).gte("canonical_version", 1).order("name");
      if (error) throw new Error(`Material schema unavailable (${error.code || "database-error"}); apply migration and seed first.`);
      return data || [];
    },
    async mapping(materialId, storeId) {
      const { data, error } = await client.from("store_products").select("product_url").eq("material_id", materialId).eq("store_id", storeId).eq("active", true).maybeSingle();
      if (error) throw new Error(`Product mapping unavailable (${error.code || "database-error"}).`);
      return data?.product_url;
    },
    async save(payload) {
      const { data, error } = await client.rpc("save_verified_price", { payload });
      if (error) throw new Error(`Atomic price write failed (${error.code || "database-error"}).`);
      if (typeof data !== "string" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(data)) throw new Error("Atomic price write returned no price identifier.");
      return data;
    },
  };
}
export function databaseRepository() {
  dotenv.config({ path: ".env.local", quiet: true });
  const missing = ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"].filter((name) => !process.env[name]?.trim());
  if (missing.length) throw Object.assign(new Error(`Missing required server configuration: ${missing.join(", ")}.`), {
    code: "missing-configuration", missing_environment: missing,
  });
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return createRepository(createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } }));
}
export function pricePayload(material, storeId, product, source = "automatic") {
  const url = productUrl(storeId, product.url);
  if (!url) throw new Error("Invalid official product URL.");
  if (typeof product.retrievedAt !== "string" || !Number.isFinite(Date.parse(product.retrievedAt)) || Date.parse(product.retrievedAt) > Date.now() + 300000)
    throw Object.assign(new Error("A valid actual retrieval timestamp is required."), { code: "invalid-observation-time" });
  return { material_id: material.id, store_id: storeId, product_name: product.name, product_url: url,
    price: product.price, package_quantity: product.packageQuantity, base_unit: product.unit, currency: "EUR",
    source, price_scope: "chain", checked_at: product.retrievedAt,
    external_id: product.externalId || null, availability: product.availability || null, match_evidence: product.matchEvidence };
}

/** No write is attempted until a valid current offer has passed every canonical check. */
export async function updateMaterial(material, { repository, reader, stores = STORE_IDS, dryRun = false, candidateUrls = {}, canonicalMaterials = [], candidateUrlsByMaterial = {}, log = () => {} }) {
  const standard = buildStandard(material), report = { material: material.slug || material.id, name: material.name, stores: [] };
  if (!standard) { report.status = "unsupported-canonical-specification"; return report; }
  const candidates = [];
  for (const storeId of stores) {
    const row = { store: storeId, chain_id: storeId, requested_material_id: material.id, status: "unavailable", retained_previous_price: true,
      reader_products_found: 0, matched_product: null, package_size: null, package_price: null, product_url: null, saved_to_supabase: false, rejection_reason: null }; report.stores.push(row);
    try {
      const result = await findStoreProduct(material, { storeId, repository, reader, canonicalMaterials,
        candidateUrls: candidateUrls[storeId] || [], candidateUrlsByMaterial });
      row.attempts = result.attempts;
      row.errors = result.errors;
      row.reader_products_found = result.attempts.reduce((total, attempt) => total + (attempt.reader_products_found || 0), 0);
      if (!result.product) {
        row.status = "no-exact-verified-offer";
        row.rejection_reason = [...new Set(result.attempts.flatMap((attempt) => [attempt.rejection_reason, ...(attempt.products || []).map((product) => product.rejection_reason)]).filter(Boolean))].join("; ") || "no-compatible-verified-offer";
      } else {
        for (const [index, verified] of (result.verifiedOffers || [result]).entries()) {
          const observation = index === 0 ? row : { ...row };
          if (index > 0) report.stores.push(observation);
          candidates.push({ store: storeId, price: verified.product.price, ...verified, row: observation }); observation.status = "candidate";
          observation.matched_product = verified.product.name;
          observation.match_score = verified.product.matchScore; observation.detected_family = verified.product.matchEvidence.detected_family;
          observation.observed_specs = verified.product.matchEvidence.observed_specs;
          observation.package_size = { quantity: verified.product.packageQuantity, unit: verified.product.unit, specs: verified.actualMaterial.specs };
          observation.package_price = verified.product.price; observation.product_url = verified.product.url;
        }
      }
    } catch (error) {
      row.status = error.code || "collection-error";
      row.rejection_reason = row.status;
      row.attempts = error.collectionAttempts || [];
      row.reader_products_found = row.attempts.reduce((total, attempt) => total + (attempt.reader_products_found || 0), 0);
      row.error = error.name === "CollectionError" ? error.message : "Retrieval or mapping lookup failed; no price was written.";
    }
    log(`${material.name} | ${storeId}: ${row.status}`);
  }
  // Package totals from different sizes are not comparable price outliers.
  const byActualMaterial = new Map();
  for (const candidate of candidates) {
    const id = candidate.actualMaterial.id;
    if (!byActualMaterial.has(id)) byActualMaterial.set(id, []);
    byActualMaterial.get(id).push(candidate);
  }
  const accepted = new Set([...byActualMaterial.values()].flatMap((group) => filterCrossStorePriceOutliers(group)));
  for (const candidate of candidates) {
    const { row, store, product, actualMaterial, matchKind } = candidate;
    if (!accepted.has(candidate)) { row.status = "price-outlier"; row.rejection_reason = "price-outlier-for-same-package"; continue; }
    let payload;
    try { payload = pricePayload(actualMaterial, store, product); }
    catch (error) { row.status = "invalid-observation"; row.rejection_reason = error.code || "invalid-price-payload"; continue; }
    try {
      if (!dryRun) await repository.save(payload);
      Object.assign(row, { status: dryRun ? "verified-dry-run" : "saved", retained_previous_price: dryRun,
        saved_to_supabase: !dryRun,
        material_id: actualMaterial.id, canonical_slug: actualMaterial.slug, preferred_material_id: material.id, match_kind: matchKind,
        price: product.price, unit_price: product.unitPrice, unit: product.unit, package_quantity: product.packageQuantity,
        product_name: product.name, product_url: product.url, checked_at: payload.checked_at });
    } catch { row.status = "save-failed"; row.rejection_reason = "database-save-failed"; }
  }
  report.status = report.stores.some((row) => ["saved", "verified-dry-run"].includes(row.status)) ? "ok" : "unavailable";
  return report;
}

export function parseArguments(args) {
  const options = { dryRun: false, stores: STORE_IDS, limit: Infinity, query: "", report: "work/price-update-last.json" };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run") options.dryRun = true;
    else if (["--stores", "--limit", "--materials-file", "--candidates", "--report"].includes(arg)) {
      const value = args[++i]; if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      if (arg === "--stores") options.stores = value.split(",");
      else if (arg === "--limit") options.limit = Number(value);
      else if (arg === "--materials-file") options.materialsFile = value;
      else if (arg === "--candidates") options.candidatesFile = value;
      else options.report = value;
    } else if (arg.startsWith("--")) throw new Error(`Unknown argument ${arg}`);
    else options.query += `${arg} `;
  }
  if (options.stores.some((store) => !STORE_IDS.includes(store)) || options.stores.length === 0) throw new Error("Unknown retailer.");
  if (!(options.limit > 0)) throw new Error("--limit must be positive.");
  if (options.materialsFile && !options.dryRun) throw new Error("--materials-file is restricted to read-only --dry-run.");
  return options;
}
export function summarizeReport(report) {
  const rows = report.materials.flatMap((material) => material.stores);
  const verified = (row) => ["saved", "verified-dry-run"].includes(row.status);
  // A missing compatible product is normal. Access, transport and mapping failures
  // must remain failures even when another retailer returned a valid offer.
  const collectionFailed = (row) => Boolean(row.error) || row.status === "invalid-observation"
    || row.errors?.some((error) => error.code !== "not-found");
  report.verified = rows.filter(verified).length;
  report.write_failures = rows.filter((row) => row.status === "save-failed").length;
  report.collection_failures = rows.filter(collectionFailed).length;
  report.unavailable = rows.length - report.verified;
  report.stores = Object.fromEntries(report.requested_stores.map((store) => {
    const attempts = rows.filter((row) => row.store === store);
    return [store, { attempted: attempts.length, verified: attempts.filter(verified).length,
      write_failures: attempts.filter((row) => row.status === "save-failed").length,
      collection_failures: attempts.filter(collectionFailed).length }];
  }));
  report.status = report.failure ? "failed"
    : report.write_failures || report.collection_failures ? (report.verified ? "partial-failure" : "failed")
    : !report.verified ? "no-verified-offers"
    : report.unavailable || report.materials.some((material) => material.status === "unsupported-canonical-specification") ? "partial" : "ok";
  report.exit_code = report.failure || report.write_failures || report.collection_failures ? 1 : report.verified ? 0 : 2;
  return report;
}

export async function main(args = process.argv.slice(2), { repositoryFactory = databaseRepository, readerFactory = createShopReader, log = console.log } = {}) {
  const options = parseArguments(args);
  const report = { started_at: new Date().toISOString(), dry_run: options.dryRun, requested_stores: options.stores, materials: [] };
  let stage = "initialization";
  try {
    const repository = options.materialsFile ? { mapping: async () => null } : repositoryFactory();
    const canonicalMaterials = options.materialsFile ? JSON.parse(await readFile(options.materialsFile, "utf8")) : await repository.materials();
    let materials = canonicalMaterials;
    const query = normalize(options.query);
    if (query && query !== "all") materials = materials.filter((m) => normalize(`${m.name} ${m.slug} ${m.product_family}`).includes(query));
    materials = groupCanonicalMaterials(materials).slice(0, options.limit);
    if (!materials.length) throw Object.assign(new Error("No active canonical materials matched."), { code: "no-materials" });
    const candidateUrls = options.candidatesFile ? JSON.parse(await readFile(options.candidatesFile, "utf8")) : {};
    const reader = readerFactory();
    stage = "collection";
    for (const material of materials) report.materials.push(await updateMaterial(material, {
      repository, reader, stores: options.stores, dryRun: options.dryRun,
      canonicalMaterials, candidateUrlsByMaterial: candidateUrls,
      candidateUrls: candidateUrls[material.slug] || candidateUrls[material.id] || {}, log }));
  } catch (error) {
    // Never serialize raw client/network errors, connection URLs or credentials.
    report.failure = error.code === "missing-configuration"
      ? { code: error.code, message: error.message, missing_environment: error.missing_environment }
      : error.code === "no-materials" ? { code: error.code, message: error.message }
      : { code: `${stage}-failed`, message: `Price update ${stage} failed; inspect server configuration, database access and input files.` };
    log(report.failure.message);
  }
  report.completed_at = new Date().toISOString();
  summarizeReport(report);
  await mkdir(dirname(resolve(options.report)), { recursive: true });
  await writeFile(options.report, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  log(`Price update: ${report.status}. Verified offers: ${report.verified}. Collection failures: ${report.collection_failures}. Write failures: ${report.write_failures}. Report: ${options.report}. Failed retrievals retained every previous price.`);
  process.exitCode = report.exit_code;
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch((error) => {
  console.error(error.message); process.exitCode = 1;
});
