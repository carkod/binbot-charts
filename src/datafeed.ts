import { getAllSymbols, type FetchFn } from "./helpers";
import {
  getExchangeAdapter,
  resolutionToInterval,
  type ExchangeAdapter,
  type NormalizedCandle,
} from "./exchangeAdapters";
import { subscribeOnStream, unsubscribeFromStream } from "./streaming";
import { ExchangeConfig } from "./exchanges";

interface ConfigurationData {
  supports_marks: boolean;
  supports_timescale_marks: boolean;
  supports_time: boolean;
  supported_resolutions: string[];
  exchanges: { value: string; name: string; desc: string }[];
  symbols_types: { name: string; value: string }[];
}

const DEFAULT_RESOLUTIONS = [
  "1S",
  "1",
  "3",
  "5",
  "15",
  "30",
  "60",
  "120",
  "240",
  "360",
  "480",
  "720",
  "1D",
  "3D",
  "1W",
  "12M",
];

const getConfigurationData = async (
  exchange: ExchangeConfig,
): Promise<ConfigurationData> => {
  return {
    supports_marks: true,
    supports_timescale_marks: true,
    supports_time: true,
    supported_resolutions: exchange.supportedResolutions ?? DEFAULT_RESOLUTIONS,
    // Only the chart's exchange: its adapter resolves every search result.
    exchanges: [
      { value: exchange.value, name: exchange.name, desc: exchange.name },
    ],
    symbols_types: [
      {
        name: "crypto",
        value: "crypto",
      },
    ],
  };
};

interface TimescaleMark {
  id: string;
  time: number;
  color: string;
  label: string;
  tooltip: string;
}

interface SymbolInfo {
  name: string;
  ticker: string;
  description: string;
  type: string;
  session: string;
  timezone: string;
  exchange: string;
  minmov: number;
  pricescale: number;
  has_daily: boolean;
  has_intraday: boolean;
  intraday_multipliers?: string[];
  visible_plots_set: "ohlcv" | "ohlc" | "c";
  has_seconds: boolean;
  seconds_multipliers: number[];
  volume: string;
  volume_precision: number;
  data_status: string;
  resolution: string;
}

interface PeriodParams {
  from: number;
  to: number;
  firstDataRequest: boolean;
}

interface Bar {
  time: number;
  low: number;
  high: number;
  open: number;
  close: number;
  volume: number;
}

export default class Datafeed {
  private streaming: any;
  private timescaleMarks: TimescaleMark[];
  private interval: string;
  private configurationData: ConfigurationData | null = null;
  private exchangeConfig: ExchangeConfig;
  private adapter: ExchangeAdapter;
  private fetchFn?: FetchFn;

  constructor(
    timescaleMarks: TimescaleMark[] = [],
    interval: string = "1h",
    exchangeConfig: ExchangeConfig,
    fetchFn?: FetchFn,
  ) {
    this.streaming = null;
    this.timescaleMarks = timescaleMarks;
    this.interval = interval;
    this.exchangeConfig = exchangeConfig;
    this.adapter = getExchangeAdapter(this.exchangeConfig.name);
    this.fetchFn = fetchFn;
  }

  onReady = async (
    callback: (data: ConfigurationData) => void,
  ): Promise<void> => {
    this.configurationData = await getConfigurationData(this.exchangeConfig);
    callback(this.configurationData);
  };

  searchSymbols = async (
    userInput: string,
    exchange: string,
    symbolType: string,
    onResultReadyCallback: (symbols: any[]) => void,
  ): Promise<void> => {
    const { name, restApiUrl } = this.exchangeConfig;

    if (!this.adapter.searchSymbols) {
      onResultReadyCallback(
        await getAllSymbols(userInput, restApiUrl, name, this.fetchFn),
      );
      return;
    }

    let markets: string[] = [];
    try {
      markets = await this.adapter.searchSymbols(
        userInput,
        restApiUrl,
        this.fetchFn,
      );
    } catch (error) {
      console.log("[searchSymbols]: Search error", error);
    }
    onResultReadyCallback(
      markets.map((market) => ({
        symbol: market,
        full_name: market,
        description: `${name} perpetual`,
        exchange: name,
        ticker: market,
        type: "crypto",
      })),
    );
  };

  resolveSymbol = async (
    symbolName: string,
    onSymbolResolvedCallback: (symbolInfo: SymbolInfo) => void,
    onResolveErrorCallback: (error: string) => void,
  ): Promise<void> => {
    if (!symbolName) {
      await onResolveErrorCallback("cannot resolve symbol");
      return;
    }

    const symbolInfo = async (): Promise<SymbolInfo> => {
      const meta = await this.adapter.fetchSymbolMeta(
        symbolName,
        this.exchangeConfig.restApiUrl,
        this.fetchFn,
      );
      const priceScale = meta.priceScale ?? 8;

      return {
        name: symbolName,
        ticker: symbolName,
        description: symbolName,
        type: "crypto",
        session: "24x7",
        timezone: "Etc/UTC",
        exchange: this.exchangeConfig.name,
        minmov: 1,
        pricescale: Math.pow(10, priceScale),
        has_daily: true,
        has_intraday: true,
        visible_plots_set: "ohlcv",
        intraday_multipliers: this.exchangeConfig.intradayMultipliers,
        has_seconds: !this.exchangeConfig.supportedResolutions,
        seconds_multipliers: [1],
        volume: "hundreds",
        volume_precision: 9,
        data_status: "streaming",
        resolution: "1h",
      };
    };
    const symbol = await symbolInfo();
    onSymbolResolvedCallback(symbol);
  };

  getBars = async (
    symbolInfo: SymbolInfo,
    resolution: string,
    periodParams: PeriodParams,
    onHistoryCallback: (bars: Bar[], meta: { noData: boolean }) => void,
    onErrorCallback: (error: any) => void,
  ): Promise<void> => {
    const { from, to, firstDataRequest } = periodParams;

    // Only fetch on the first data request; tell TradingView there's
    // no older history so it stops paginating backwards.
    if (!firstDataRequest) {
      onHistoryCallback([], { noData: true });
      return;
    }

    const interval = resolutionToInterval(resolution);

    try {
      const data: NormalizedCandle[] = await this.adapter.fetchBars(
        { symbol: symbolInfo.name, interval, from, to },
        this.exchangeConfig.restApiUrl,
        this.fetchFn,
      );

      if (!Array.isArray(data) || data.length === 0) {
        onHistoryCallback([], { noData: true });
        return;
      }

      let bars: Bar[] = [];
      data.forEach((bar) => {
        if (bar[0] >= from * 1000 && bar[0] < to * 1000) {
          bars = [
            ...bars,
            {
              time: bar[0],
              low: bar[3],
              high: bar[2],
              open: bar[1],
              close: bar[4],
              volume: bar[5],
            },
          ];
        }
      });
      onHistoryCallback(bars, { noData: bars.length === 0 });
    } catch (error) {
      console.log("[getBars]: Get error", error);
      onErrorCallback(error);
    }
  };

  getTimescaleMarks(
    symbolInfo: SymbolInfo,
    from: number,
    to: number,
    onDataCallback: (marks: TimescaleMark[]) => void,
    _resolution: string,
  ): void {
    onDataCallback([...this.timescaleMarks]);
  }

  async getServerTime(
    onServertimeCallback: (time: number) => void,
  ): Promise<void> {
    const serverTime = await this.adapter.fetchServerTime(
      this.exchangeConfig.restApiUrl,
      this.fetchFn,
    );
    onServertimeCallback(serverTime);
  }

  subscribeBars = (
    symbolInfo: SymbolInfo,
    resolution: string,
    onRealtimeCallback: (bar: Bar) => void,
    subscribeUID: string,
    onResetCacheNeededCallback: () => void,
  ): void => {
    // Get WebSocket URL (might be dynamic for KuCoin)
    const connectWebSocket = async () => {
      let wsUrl = this.exchangeConfig.wsUrl;
      if (this.exchangeConfig.getWsUrl) {
        try {
          wsUrl = await this.exchangeConfig.getWsUrl(
            symbolInfo.name,
            this.fetchFn,
          );
        } catch (error) {
          console.error("Failed to get WebSocket URL:", error);
          return;
        }
      }

      subscribeOnStream(
        symbolInfo,
        resolution,
        onRealtimeCallback,
        subscribeUID,
        onResetCacheNeededCallback,
        this.interval,
        wsUrl,
        this.exchangeConfig.name,
      );
    };

    // Execute connection asynchronously
    connectWebSocket();
  };

  unsubscribeBars = (subscriberUID: string): void => {
    unsubscribeFromStream(subscriberUID);
  };
}
