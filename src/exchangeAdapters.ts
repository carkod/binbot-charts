import { makeApiRequest, type FetchFn } from "./helpers";

const KUCOIN_FUTURES_API = "https://api-futures.kucoin.com";

export type NormalizedCandle = [
  number, // time in ms
  number, // open
  number, // high
  number, // low
  number, // close
  number, // volume
];

export interface ExchangeAdapter {
  fetchSymbolMeta(
    symbol: string,
    apiHost: string,
    fetchFn?: FetchFn,
  ): Promise<{ priceScale: number }>;
  fetchBars(
    params: {
      symbol: string;
      interval: string; // e.g., 1m,5m,1h,1d
      from: number; // seconds
      to: number; // seconds
    },
    apiHost: string,
    fetchFn?: FetchFn,
  ): Promise<NormalizedCandle[]>;
  fetchServerTime(apiHost: string, fetchFn?: FetchFn): Promise<number>; // seconds
  // Only for an exchange without Binance's exchange-info symbol search
  searchSymbols?(
    query: string,
    apiHost: string,
    fetchFn?: FetchFn,
  ): Promise<string[]>;
}

/** TradingView resolution to an exchange interval: "15" is 15m, "240" is 4h. */
export function resolutionToInterval(resolution: string): string {
  if (/[a-zA-Z]$/.test(resolution)) return resolution.toLowerCase();
  const minutes = parseInt(resolution);
  return minutes >= 60 ? `${minutes / 60}h` : `${minutes}m`;
}

/**
 * Check if a KuCoin symbol is a futures contract (ends with "M", e.g. XBTUSDTM)
 */
export function isKucoinFutures(symbol: string): boolean {
  return symbol.endsWith("M");
}

function mapKuCoinInterval(interval: string): string {
  if (interval.endsWith("m")) return interval.replace("m", "min");
  if (interval.endsWith("h")) return interval.replace("h", "hour");
  if (interval.endsWith("d")) return interval.replace("d", "day");
  return interval;
}

/**
 * Map interval string to KuCoin Futures granularity (in minutes).
 * Supported: 1, 5, 15, 30, 60, 120, 240, 480, 720, 1440, 10080
 */
export function mapKuCoinFuturesGranularity(interval: string): number {
  const match = interval.match(/^(\d+)([mhdw])$/);
  if (!match) return 60;
  const value = parseInt(match[1]);
  const unit = match[2];
  switch (unit) {
    case "m":
      return value;
    case "h":
      return value * 60;
    case "d":
      return value * 1440;
    case "w":
      return value * 10080;
    default:
      return 60;
  }
}

const binanceAdapter: ExchangeAdapter = {
  async fetchSymbolMeta(symbol, apiHost, fetchFn) {
    const info = await makeApiRequest(
      `api/v3/exchangeInfo?symbol=${symbol}`,
      apiHost,
      undefined,
      fetchFn,
    );
    // Use quotePrecision (price precision) instead of baseAssetPrecision
    const priceScale = Number(info.symbols?.[0]?.quotePrecision) || 8;
    return { priceScale };
  },
  async fetchBars({ symbol, interval, from, to }, apiHost, fetchFn) {
    const params = new URLSearchParams({
      symbol,
      interval,
      startTime: String(Math.abs(from * 1000)),
      endTime: String(Math.abs(to * 1000)),
      limit: String(600),
    });
    const data = await makeApiRequest(
      `api/v3/uiKlines?${params.toString()}`,
      apiHost,
      undefined,
      fetchFn,
    );
    const candles: NormalizedCandle[] = Array.isArray(data)
      ? data.map((bar: any) => [
          Number(bar[0]),
          Number(bar[1]),
          Number(bar[2]),
          Number(bar[3]),
          Number(bar[4]),
          Number(bar[5]),
        ])
      : [];
    candles.sort((a, b) => a[0] - b[0]);
    return candles;
  },
  async fetchServerTime(apiHost, fetchFn) {
    const data = await makeApiRequest(
      `api/v3/time`,
      apiHost,
      undefined,
      fetchFn,
    );
    return Number(data.serverTime) / 1000;
  },
};

let kucoinFuturesBarsAbort: AbortController | null = null;

const kucoinAdapter: ExchangeAdapter = {
  async fetchSymbolMeta(symbol, apiHost, fetchFn) {
    if (isKucoinFutures(symbol)) {
      // KuCoin Futures: GET /api/v1/contracts/{symbol}
      const info = await makeApiRequest(
        `api/v1/contracts/${symbol}`,
        KUCOIN_FUTURES_API,
        undefined,
        fetchFn,
      );
      let priceScale = 8;
      if (info?.data?.tickSize) {
        const tickNum = Number(info.data.tickSize);
        if (tickNum < 1 && tickNum > 0) {
          // Convert to string with up to 16 decimals, trim trailing zeros
          const fixed = tickNum.toFixed(16).replace(/0+$/, "");
          const dot = fixed.indexOf(".");
          priceScale = dot >= 0 ? fixed.length - dot - 1 : 0;
        } else {
          priceScale = 0;
        }
      }
      return { priceScale };
    }

    // KuCoin Spot
    const info = await makeApiRequest(
      `api/v1/symbols?symbol=${symbol}`,
      apiHost,
      undefined,
      fetchFn,
    );
    let priceScale = 8;
    if (info?.data && info.data.length > 0) {
      // Use priceIncrement (price precision) instead of baseIncrement
      const incRaw = info.data[0].priceIncrement;
      const incStr =
        typeof incRaw === "number" ? incRaw.toString() : String(incRaw || "");
      const dot = incStr.indexOf(".");
      priceScale = dot >= 0 ? Math.max(0, incStr.length - dot - 1) : 0;
    }
    return { priceScale };
  },
  async fetchBars({ symbol, interval, from, to }, apiHost, fetchFn) {
    if (isKucoinFutures(symbol)) {
      // Abort any in-flight KuCoin Futures bars request
      if (kucoinFuturesBarsAbort) {
        kucoinFuturesBarsAbort.abort();
      }
      kucoinFuturesBarsAbort = new AbortController();
      const { signal } = kucoinFuturesBarsAbort;

      // granularity is in minutes: 1,5,15,30,60,120,240,480,720,1440,10080
      const granularity = mapKuCoinFuturesGranularity(interval);
      const fromMs = from * 1000;
      let currentTo = to * 1000;
      let allCandles: NormalizedCandle[] = [];

      // KuCoin Futures API returns ~200 candles per request and has no limit param.
      // Paginate backwards: fetch ending at `to`, then use the earliest candle as
      // the next `to`, until we reach `from` or get no more data.
      const MAX_PAGES = 10; // safety cap to avoid runaway requests
      for (let page = 0; page < MAX_PAGES; page++) {
        const params = new URLSearchParams({
          symbol,
          granularity: String(granularity),
          to: String(currentTo),
        });

        const resp = await makeApiRequest(
          `api/v1/kline/query?${params.toString()}`,
          KUCOIN_FUTURES_API,
          { signal },
          fetchFn,
        );
        const raw = Array.isArray(resp?.data) ? resp.data : [];
        if (raw.length === 0) break;

        const candles: NormalizedCandle[] = raw.map((bar: any) => [
          Number(bar[0]),
          Number(bar[1]),
          Number(bar[2]),
          Number(bar[3]),
          Number(bar[4]),
          Number(bar[5]),
        ]);

        allCandles = allCandles.concat(candles);

        // Find the earliest candle timestamp in this batch
        const earliest = Math.min(...candles.map((c) => c[0]));

        // Stop if we've reached or passed the requested `from` time
        if (earliest <= fromMs) break;

        // Use earliest as the next `to` to fetch older data
        currentTo = earliest;
      }

      // Deduplicate by timestamp and sort
      const seen = new Set<number>();
      const unique = allCandles.filter((c) => {
        if (seen.has(c[0])) return false;
        seen.add(c[0]);
        return true;
      });
      unique.sort((a, b) => a[0] - b[0]);
      return unique;
    }

    // KuCoin Spot
    const type = mapKuCoinInterval(interval);
    const params = new URLSearchParams({
      symbol,
      type,
      startAt: String(from),
      endAt: String(to),
    });
    const resp = await makeApiRequest(
      `api/v1/market/candles?${params.toString()}`,
      apiHost,
      undefined,
      fetchFn,
    );
    const raw = Array.isArray(resp?.data) ? resp.data : [];
    // Spot candle format: [time(s), open, close, high, low, volume, turnover]
    const candles: NormalizedCandle[] = raw.map((bar: any) => [
      Number(bar[0]) * 1000,
      Number(bar[1]),
      Number(bar[3]), // high
      Number(bar[4]), // low
      Number(bar[2]), // close
      Number(bar[5]), // volume
    ]);
    candles.sort((a, b) => a[0] - b[0]);
    return candles;
  },
  async fetchServerTime(apiHost, fetchFn) {
    const data = await makeApiRequest(
      `api/v1/timestamp`,
      apiHost,
      undefined,
      fetchFn,
    );
    return Number(data.data) / 1000;
  },
};

// A perp price has at most this many decimals, less the market's size decimals.
const HYPERLIQUID_PRICE_DECIMALS = 6;

// The main perp DEX and the xyz HIP-3 DEX
const HYPERLIQUID_DEXS = ["", "xyz"];

/** Hyperliquid answers every public read on POST /info. */
function hyperliquidInfo(
  body: Record<string, unknown>,
  apiHost: string,
  fetchFn?: FetchFn,
) {
  return makeApiRequest(
    "info",
    apiHost,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    fetchFn,
  );
}

/** Symbols are Hyperliquid's own names: `BTC`, `kPEPE`, `xyz:TSLA`. */
const hyperliquidAdapter: ExchangeAdapter = {
  async searchSymbols(query, apiHost, fetchFn) {
    const metas = await Promise.all(
      HYPERLIQUID_DEXS.map((dex) =>
        hyperliquidInfo({ type: "meta", dex }, apiHost, fetchFn),
      ),
    );
    const wanted = query.toLowerCase();
    return metas
      .flatMap((meta) => meta.universe)
      .filter(
        (market: any) =>
          !market.isDelisted && market.name.toLowerCase().includes(wanted),
      )
      .map((market: any) => market.name);
  },
  async fetchSymbolMeta(symbol, apiHost, fetchFn) {
    const dex = symbol.includes(":") ? symbol.split(":")[0] : "";
    const meta = await hyperliquidInfo({ type: "meta", dex }, apiHost, fetchFn);
    const market = meta.universe?.find((item: any) => item.name === symbol);
    if (!market) throw new Error(`Unknown Hyperliquid market ${symbol}`);
    return { priceScale: HYPERLIQUID_PRICE_DECIMALS - market.szDecimals };
  },
  async fetchBars({ symbol, interval, from, to }, apiHost, fetchFn) {
    // Up to 5,000 candles a request, oldest first.
    const data = await hyperliquidInfo(
      {
        type: "candleSnapshot",
        req: {
          coin: symbol,
          interval,
          startTime: from * 1000,
          endTime: to * 1000,
        },
      },
      apiHost,
      fetchFn,
    );
    return (Array.isArray(data) ? data : []).map((bar: any) => [
      Number(bar.t),
      Number(bar.o),
      Number(bar.h),
      Number(bar.l),
      Number(bar.c),
      Number(bar.v),
    ]);
  },
  async fetchServerTime(apiHost, fetchFn) {
    const status = await hyperliquidInfo(
      { type: "exchangeStatus" },
      apiHost,
      fetchFn,
    );
    return Number(status.time) / 1000;
  },
};

export function getExchangeAdapter(exchangeName: string): ExchangeAdapter {
  const name = exchangeName?.toLowerCase();
  if (name === "kucoin") return kucoinAdapter;
  if (name === "hyperliquid") return hyperliquidAdapter;
  return binanceAdapter;
}
