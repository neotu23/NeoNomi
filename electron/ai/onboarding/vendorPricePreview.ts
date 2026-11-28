import path from "node:path";
import { createSingleFlightCache } from "../../shared/boundedCache";
import { readCatalog } from "../../catalog/catalogStore";
import { userVendorBaseUrl } from "../../catalog/userVendorBase";
import { isJsonRecord } from "../../jsonUtils";
import { builtinVendorKeyOfKey } from "../../shared/builtinVendorIdentity";
import { VENDOR_PRICE_RECHECK_MS, type VendorPricePreview, type VendorPriceQuery } from "../../shared/contracts/vendorPricePreview";
import { builtinVendorSeed } from "../../catalog/builtinVendorSeeds";
import { codeDeclaredFallbackOrigins, fetchVendorWithBaseFallback, rewriteVendorUrl } from "../../vendor/vendorBaseFallback";
import { readJsonFile, writeJsonFileAtomic } from "../../jsonFile";
import { getSettingsRoot } from "../../settings/settingsRoot";

const PRICE_TABLE_TTL_MS = 24 * 60 * 60_000;
const MAX_AGE = 5 * 60_000;
const cache = createSingleFlightCache<string, unknown>({
  maxEntries: 128, ttlMs: MAX_AGE, order: "fifo", evictBeforeSet: true,
  cacheResult: (body) => body !== null,
});

/**
 * 和生成 / 轮询 / 上传同一个出站函数：主域连不上、自愈梯子换到官方备用域后，价目请求跟着换。
 * 缓存按改写后的地址记；读失败不留缓存，换线后下一次立刻重读。
 */
function fetchPublicPrices(url: string): Promise<unknown> {
  return fetchVendorWithBaseFallback(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(8000) })
    .then(async (r) => { if (r.ok) return r.json(); await r.body?.cancel(); return null; }).catch(() => null);
}

function tableModels(table: unknown): Record<"image" | "video", unknown[]> | null {
  if (!isJsonRecord(table) || table.success !== true || !isJsonRecord(table.data) || !isJsonRecord(table.data.models)) return null;
  const { image, video } = table.data.models;
  return Array.isArray(image) && Array.isArray(video) && (image.length || video.length) ? { image, video } : null;
}

type PriceTableSnapshot = { version: 1; checkedAt: number; table: unknown };

/** One persisted snapshot for the official service, including its alternate origins. */
export class ApimartPriceTable {
  private snapshot: PriceTableSnapshot | null = null;
  private hydrated = false;
  private retryAfter = 0;
  private readonly refresh = createSingleFlightCache<string, PriceTableSnapshot | null>({
    maxEntries: 1,
    cacheResult: () => false,
  });

  constructor(private readonly file: string) {}

  async read(url: URL): Promise<PriceTableSnapshot | null> {
    if (!this.hydrated) {
      this.hydrated = true;
      try {
        const disk = readJsonFile(this.file);
        if (isJsonRecord(disk) && disk.version === 1 && typeof disk.checkedAt === "number"
          && Number.isFinite(disk.checkedAt) && tableModels(disk.table)) {
          this.snapshot = { version: 1, checkedAt: disk.checkedAt, table: disk.table };
        }
      } catch {
        // A missing or damaged cache is replaceable with the next successful public read.
      }
    }
    const now = Date.now();
    if (this.snapshot && this.snapshot.checkedAt <= now && now - this.snapshot.checkedAt < PRICE_TABLE_TTL_MS) return this.snapshot;
    if (now < this.retryAfter && this.retryAfter - now <= VENDOR_PRICE_RECHECK_MS) return null;
    return this.refresh.getOrLoad("apimart", async () => {
      const table = await fetchPublicPrices(url.href);
      if (!tableModels(table)) {
        this.retryAfter = Date.now() + VENDOR_PRICE_RECHECK_MS;
        return null;
      }
      this.retryAfter = 0;
      this.snapshot = { version: 1, checkedAt: Date.now(), table };
      try {
        writeJsonFileAtomic(this.file, this.snapshot);
      } catch {
        // A failed cache write does not invalidate a verified quote for this session.
      }
      return this.snapshot;
    });
  }
}

let priceTable: ApimartPriceTable | undefined;
function readPriceTable(url: URL): Promise<PriceTableSnapshot | null> {
  priceTable ??= new ApimartPriceTable(path.join(getSettingsRoot(), "apimart-price-table.json"));
  return priceTable.read(url);
}

function outputPrice(rate: unknown, units: number, source: string): VendorPricePreview | null {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) return null;
  const usd = rate * units;
  return Number.isFinite(usd * 10) ? { source, usd, credits: usd * 10 } : null;
}

function videoPrice(query: VendorPriceQuery, row: Record<string, unknown>, source: string): VendorPricePreview | null {
  const { fixed_prices: rates } = row;
  if (row.billing_type !== "per_second" || row.specification !== "second" || row.billing_tiers
    || row.precharge_billing_type || row.token_price || query.hasVideoInput !== false
    || !isJsonRecord(rates) || rates.unit !== "usd_per_second" || rates.dimension !== "resolution" || !Array.isArray(rates.items)) return null;
  const seconds = query.durationSec;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const items = rates.items.filter(isJsonRecord);
  const audioRate = items.some(item => typeof item.key === "string" && item.key.toLowerCase().endsWith("-audio"));
  if (audioRate && typeof query.hasAudio !== "boolean") return null;
  const key = (query.resolution ?? "").toLowerCase() + (audioRate && query.hasAudio ? "-audio" : "");
  const matches = items.filter(item => typeof item.key === "string" && item.key.toLowerCase() === key);
  const tier = items.length === 1 && items[0].key === "default" ? items[0] : matches.length === 1 ? matches[0] : undefined;
  return outputPrice(tier?.after_discount, seconds * query.count, source);
}

export function publicPriceFor(query: VendorPriceQuery, detail: unknown, table: unknown, source: string): VendorPricePreview | null {
  if (!query || !["image", "video"].includes(query.kind) || !Number.isSafeInteger(query.count) || query.count <= 0
    || !Number.isSafeInteger(query.referenceCount) || query.referenceCount < 0 || typeof query.modelId !== "string") return null;
  const rows = tableModels(table)?.[query.kind];
  const matches = rows?.filter((row): row is Record<string, unknown> => isJsonRecord(row) && row.id === query.modelId);
  const row = matches?.length === 1 ? matches[0] : null;
  if (query.kind === "video") return row ? videoPrice(query, row, source) : null;
  if (query.referenceCount !== 0 || query.hasVideoInput === true) return null;
  if (!isJsonRecord(detail) || detail.success !== true || !isJsonRecord(detail.data)) return null;
  const d = detail.data;
  if (d.model_name !== query.modelId || !isJsonRecord(d.membership) || d.membership.category !== query.kind
      || d.billing_tiers) return null;
  if (d.precharge_billing_type === "size_quality_token_formula" && d.billing_type === "tiered_token"
      && isJsonRecord(d.pricing) && d.pricing.unit === "usd_per_million_tokens" && isJsonRecord(d.size_quality_paid_prices)) {
    // An explicit fixed output size/quality has an official token estimate. Input and actual billed tokens are unknown.
    if (!query.size || !query.quality || !query.resolution || query.size === "auto" || query.quality === "auto") return null;
    const resolution = query.resolution.toLowerCase();
    const tier = d.size_quality_paid_prices[query.size + (resolution === "1k" ? "" : "@" + resolution)];
    const estimate = isJsonRecord(tier) ? tier[query.quality] : null;
    if (typeof estimate !== "number" || estimate <= 0 || !Number.isFinite(estimate * query.count * 10)) return null;
    const usd = estimate * query.count;
    return { source, usd, credits: usd * 10, basis: "output-estimate" };
  }
  if (d.precharge_billing_type || d.token_price) return null;
  // The single-model endpoint omits the fixed image unit. Require it from the official table.
  if (!row || row.specification !== "image" || !isJsonRecord(row.fixed_prices) || row.fixed_prices.unit !== "usd_per_image") return null;
  let rate: unknown = d.paid_price;
  if (d.resolution_enabled === true || d.resolution_paid_prices !== undefined) {
    if (!isJsonRecord(d.resolution_paid_prices) || typeof query.resolution !== "string" || !query.resolution.trim()) return null;
    const key = query.resolution.toLowerCase();
    rate = Object.entries(d.resolution_paid_prices).find(([k]) => k.toLowerCase() === key)?.[1];
  }
  return outputPrice(rate, query.count, source);
}

function publicPriceUrls(vendor: ReturnType<typeof readCatalog>["vendors"][number]) {
  const builtinKey = builtinVendorKeyOfKey(vendor.key);
  const seed = builtinVendorSeed(builtinKey);
  const pricing = seed?.publicPricing;
  if (!seed || !pricing) return null;
  const base = userVendorBaseUrl(vendor);
  if (!URL.canParse(base)) return null;
  const url = new URL(base);
  if (url.username || url.password || !["/", "/v1", "/v1/"].includes(url.pathname)
      || ![new URL(seed.baseUrl).origin, ...codeDeclaredFallbackOrigins(builtinKey)].includes(url.origin)) return null;
  return { list: new URL(pricing.listPath, url.origin), model: new URL(pricing.modelPath, url.origin) };
}

export function startVendorPriceRefresh(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const run = async () => {
    for (const vendor of readCatalog().vendors) {
      if (!vendor.enabled || !vendor.hasApiKey) continue;
      const urls = publicPriceUrls(vendor);
      if (urls) return readPriceTable(urls.list);
    }
    return null;
  };
  const check = async () => {
    const snapshot = await run().catch(() => null);
    if (stopped) return;
    const delay = snapshot
      ? Math.max(1, snapshot.checkedAt + PRICE_TABLE_TTL_MS - Date.now())
      : VENDOR_PRICE_RECHECK_MS;
    timer = setTimeout(() => { void check(); }, delay);
    timer.unref();
  };
  void check();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

export async function readVendorPricePreview(query: VendorPriceQuery): Promise<VendorPricePreview | null> {
  if (!query || typeof query.vendorKey !== "string" || typeof query.modelId !== "string" || !/^[a-z0-9][a-z0-9._/-]{0,159}$/i.test(query.modelId)) return null;
  const vendor = readCatalog().vendors.find(v => v.key === query.vendorKey);
  const urls = vendor && publicPriceUrls(vendor);
  if (!urls) return null;
  if (query.kind === "video") {
    const snapshot = await readPriceTable(urls.list);
    if (!snapshot) return null;
    const quote = publicPriceFor(query, null, snapshot.table, rewriteVendorUrl(urls.list.href));
    return quote && { ...quote, expiresAt: snapshot.checkedAt + PRICE_TABLE_TTL_MS };
  }
  urls.model.searchParams.set("model", query.modelId);
  const [detail, snapshot] = await Promise.all([
    cache.getOrLoad(rewriteVendorUrl(urls.model.href), () => fetchPublicPrices(urls.model.href)),
    readPriceTable(urls.list),
  ]);
  return publicPriceFor(query, detail, snapshot?.table, rewriteVendorUrl(urls.model.href));
}
