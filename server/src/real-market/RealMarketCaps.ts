import type { InstrumentMarketCap, MarketCapObservation } from "@gupiaomoniqi/shared";
import type { ProviderInstrumentSnapshot } from "./types.js";

type MarketCapKind = keyof InstrumentMarketCap;
type QueryClient = {
  query<T>(query: string, parameters?: unknown[]): Promise<{ rows: T[] }>;
};
interface CapRow {
  kind: MarketCapKind;
  amount: number;
  currency: MarketCapObservation["currency"];
  provider: MarketCapObservation["provider"];
  source_updated_at: Date | string | null;
  observed_at: Date | string;
}

// Preserve major currency units and keep each provider field independent.
export function readEastmoneyAMarketCap(
  row: Record<string, unknown>,
  market: string,
  exchange: string,
  symbol: string,
  observedAt: string,
  sourceUpdatedAt: string | null,
): InstrumentMarketCap | undefined {
  // Only the A-share convention has been verified; mainland B-shares and
  // listings in other markets must not inherit the A-share scope or currency.
  const isA = (exchange === "1" && /^(?:60[0135]|688)\d{3}$/.test(symbol)) ||
    (exchange === "0" && /^(?:00[0-3]|30[01])\d{3}$/.test(symbol));
  if (market !== "CN" || !isA) return undefined;
  const read = (raw: unknown): number | undefined => {
    if (typeof raw !== "number" && typeof raw !== "string") return undefined;
    if (typeof raw === "string" && !/^\d+(?:\.\d+)?$/.test(raw.trim())) return undefined;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
  };
  const total = read(row.f20);
  const circulating = read(row.f21);
  const make = (amount: number): MarketCapObservation => ({
    amount, currency: "CNY", provider: "EASTMONEY", observedAt,
    ...(sourceUpdatedAt === null ? {} : { sourceUpdatedAt }),
  });
  const result: InstrumentMarketCap = {};
  if (total !== undefined) result.total = make(total);
  if (circulating !== undefined && (total === undefined || circulating <= total)) {
    result.circulating = make(circulating);
  }
  return result.total || result.circulating ? result : undefined;
}

export async function writeMarketCaps(
  transaction: QueryClient,
  items: ProviderInstrumentSnapshot[],
): Promise<void> {
  const batch = items.flatMap(({ instrument, marketCap }) => {
    if (!marketCap || instrument.market !== "CN") return [];
    return (["total", "circulating"] as const).flatMap(kind => {
      const cap = marketCap[kind];
      return cap ? [{
        instrument_id: instrument.id, kind, amount: cap.amount,
        currency: cap.currency, provider: cap.provider,
        source_updated_at: cap.sourceUpdatedAt ?? null, observed_at: cap.observedAt,
      }] : [];
    });
  });
  if (batch.length === 0) return;
  await transaction.query(
    `INSERT INTO real_market_caps
        (instrument_id, kind, amount, currency, provider, source_updated_at, observed_at)
      SELECT x.instrument_id, x.kind, x.amount, x.currency, x.provider,
             x.source_updated_at, x.observed_at
        FROM jsonb_to_recordset($1::jsonb) AS x(
          instrument_id text, kind text, amount float8, currency text, provider text,
          source_updated_at timestamptz, observed_at timestamptz
        )
      ON CONFLICT (instrument_id, kind) DO UPDATE SET
        amount = excluded.amount,
        currency = excluded.currency,
        provider = excluded.provider,
        source_updated_at = excluded.source_updated_at,
        observed_at = excluded.observed_at
      WHERE
        (excluded.source_updated_at IS NOT NULL AND (
          real_market_caps.source_updated_at IS NULL OR
          excluded.source_updated_at > real_market_caps.source_updated_at OR
          (excluded.source_updated_at = real_market_caps.source_updated_at AND
           excluded.observed_at > real_market_caps.observed_at AND
           excluded.amount IS DISTINCT FROM real_market_caps.amount)
        )) OR (
          excluded.source_updated_at IS NULL AND real_market_caps.source_updated_at IS NULL AND
          excluded.observed_at > real_market_caps.observed_at AND
          excluded.amount IS DISTINCT FROM real_market_caps.amount
        )`,
    [JSON.stringify(batch)],
  );
}

export async function getMarketCap(client: QueryClient, instrumentId: string): Promise<InstrumentMarketCap | undefined> {
  const { rows } = await client.query<CapRow>(
    `SELECT kind, amount, currency, provider, source_updated_at, observed_at
       FROM real_market_caps WHERE instrument_id = $1`,
    [instrumentId],
  );
  if (!rows.length) return undefined;
  const out: InstrumentMarketCap = {};
  for (const row of rows) {
    out[row.kind] = {
      amount: row.amount, currency: row.currency, provider: row.provider,
      observedAt: new Date(row.observed_at).toISOString(),
      ...(row.source_updated_at === null ? {} : { sourceUpdatedAt: new Date(row.source_updated_at).toISOString() }),
    };
  }
  return out;
}
