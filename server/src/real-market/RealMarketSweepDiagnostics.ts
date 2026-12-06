import type { StockMarket } from "@gupiaomoniqi/shared";
import { EastmoneyProviderError } from "./EastmoneyProvider.js";
import type { ProviderPageDescriptor, ProviderPageState } from "./types.js";

const SAMPLE_LIMIT = 24;

export interface SweepFailureReason {
  stage: "fetch" | "write";
  code: string;
  httpStatus?: number;
}

export interface SweepPageDiagnostic extends ProviderPageDescriptor {
  attempts: number;
  failures: SweepFailureReason[];
  lastSuccessAt: string | null;
  previousConsecutiveFailures: number;
}

interface SweepMarketSummary {
  market: StockMarket;
  totalPages: number;
  completedPages: number;
  failedPages: number;
  lastSuccessAt: string | null;
  membershipComplete: boolean;
}

export type RealMarketSweepDiagnostic = {
  event: "real_market_sweep";
  provider: "EASTMONEY_WEBGUEST";
  sweepId: string;
  startedAt: string | null;
  completedAt: string;
} & ({
  outcome: "completed" | "degraded";
  durationMs: number;
  totalPages: number;
  completedPages: number;
  failedPages: number;
  retriedPages: number;
  recoveredPages: number;
  failedPageSamples: SweepPageDiagnostic[];
  recoveredPageSamples: SweepPageDiagnostic[];
  markets: SweepMarketSummary[];
} | {
  outcome: "error";
  errorCode: "SWEEP_ERROR";
});

// Internal errors can contain endpoint URLs with tokens, SQL or arbitrary payloads.
// Emit only stage, bounded status, and controlled reason codes to journald.
export function sweepFailureReason(error: unknown, stage: SweepFailureReason["stage"]): SweepFailureReason {
  if (stage === "write") return { stage, code: "PAGE_WRITE_ERROR" };
  if (error instanceof EastmoneyProviderError) {
    const httpStatus = error.httpStatus;
    if (httpStatus !== undefined && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) {
      return { stage, code: error.code, httpStatus };
    }
    if (isTimeout(error.cause)) return { stage, code: "TIMEOUT" };
    return { stage, code: error.code };
  }
  return { stage, code: isTimeout(error) ? "TIMEOUT" : "FETCH_ERROR" };
}

function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const cause = error.cause;
  return cause != null && typeof cause === "object" && "code" in cause &&
    (cause.code === "UND_ERR_CONNECT_TIMEOUT" || cause.code === "UND_ERR_HEADERS_TIMEOUT" ||
      cause.code === "UND_ERR_BODY_TIMEOUT" || cause.code === "ETIMEDOUT");
}

export class RealMarketSweepPages {
  readonly failedPageSamples: SweepPageDiagnostic[] = [];
  readonly recoveredPageSamples: SweepPageDiagnostic[] = [];
  retriedPages = 0;
  recoveredPages = 0;
  readonly #previousFailures = new Map<StockMarket, Map<number, ProviderPageState>>();

  constructor(previousStates: ProviderPageState[], pageSize: number) {
    for (const state of previousStates) {
      if (state.pageSize !== pageSize) continue;
      const pages = this.#previousFailures.get(state.market) ?? new Map();
      pages.set(state.page, state);
      this.#previousFailures.set(state.market, pages);
    }
  }

  record(descriptor: ProviderPageDescriptor, failures: SweepFailureReason[], succeeded: boolean): void {
    const previous = this.#previousFailures.get(descriptor.market)?.get(descriptor.page);
    const previousConsecutiveFailures = previous?.consecutiveFailures ?? 0;
    if (failures.length && (succeeded || failures.length > 1)) this.retriedPages += 1;
    if (succeeded && failures.length === 0 && previousConsecutiveFailures === 0) return;
    const sample: SweepPageDiagnostic = {
      ...descriptor,
      attempts: failures.length + (succeeded ? 1 : 0),
      failures,
      lastSuccessAt: previous?.lastSuccessAt ?? null,
      previousConsecutiveFailures,
    };
    if (succeeded) {
      this.recoveredPages += 1;
      if (this.recoveredPageSamples.length < SAMPLE_LIMIT) this.recoveredPageSamples.push(sample);
    } else if (this.failedPageSamples.length < SAMPLE_LIMIT) {
      this.failedPageSamples.push(sample);
    }
  }
}
