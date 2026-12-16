import { vi, describe, it, expect, beforeEach, afterEach } from "vitest";
vi.mock("../src/charting_library", async () => {
  return await import("./__mocks__/charting_library.js");
});
import { cleanup, render, waitFor } from "@testing-library/react";
import TVChartContainer from "../src/main";
import { getExchangeAdapter } from "../src/exchangeAdapters";
import { SUPPORTED_EXCHANGES } from "../src/exchanges";
import { getAllSymbols, makeApiRequest } from "../src/helpers";
import { widget } from "./__mocks__/charting_library.js";

global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const json = (body: unknown) => async () =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });

const urls = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map(([url]) => String(url));

describe("exchange requests with an injected fetch function", () => {
  const globalFetch = vi.fn(json({ unexpected: true }));

  beforeEach(() => {
    globalFetch.mockClear();
    vi.stubGlobal("fetch", globalFetch);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses the current global fetch when no function is given", async () => {
    const first = vi.fn(json({ n: 1 }));
    vi.stubGlobal("fetch", first);
    await makeApiRequest("api/v1/timestamp", "https://api.kucoin.com");

    const second = vi.fn(json({ n: 2 }));
    vi.stubGlobal("fetch", second);
    await makeApiRequest("api/v1/timestamp", "https://api.kucoin.com");

    expect(urls(first)).toEqual(["/kucoin/api/v1/timestamp"]);
    expect(urls(second)).toEqual(["/kucoin/api/v1/timestamp"]);
  });

  it("keeps the same-origin proxy paths and passes the request init", async () => {
    const send = vi.fn(json({ code: "200000" }));
    await makeApiRequest(
      "api/v1/bullet-public",
      "https://api-futures.kucoin.com",
      { method: "POST" },
      send,
    );

    expect(send).toHaveBeenCalledWith("/kucoin-futures/api/v1/bullet-public", {
      method: "POST",
    });
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("sends symbol search through the function", async () => {
    const send = vi.fn(
      json({
        symbols: [
          {
            symbol: "BTCUSDT",
            status: "TRADING",
            baseAsset: "BTC",
            quoteAsset: "USDT",
            quoteAssetPrecision: 8,
          },
        ],
      }),
    );
    const symbols = await getAllSymbols(
      "btcusdt",
      "https://api.binance.com",
      "Binance",
      send,
    );

    expect(urls(send)).toEqual(["/binance/api/v3/exchangeInfo?symbol=BTCUSDT"]);
    expect(symbols).toHaveLength(1);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("sends every KuCoin futures adapter request through the function", async () => {
    const send = vi.fn(
      async (url: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify(
            String(url).includes("/contracts/")
              ? { data: { tickSize: "0.1" } }
              : String(url).includes("/kline/")
                ? { data: [[1_700_000_000_000, 1, 2, 0.5, 1.5, 10]] }
                : { data: 1_700_000_000_000 },
          ),
        ),
    );
    const adapter = getExchangeAdapter("KuCoin");
    const api = "https://api.kucoin.com";

    expect(await adapter.fetchSymbolMeta("XBTUSDTM", api, send)).toEqual({
      priceScale: 1,
    });
    expect(
      await adapter.fetchBars(
        {
          symbol: "XBTUSDTM",
          interval: "15m",
          from: 1_700_000_000,
          to: 1_700_000_900,
        },
        api,
        send,
      ),
    ).toHaveLength(1);
    expect(await adapter.fetchServerTime(api, send)).toBe(1_700_000_000);

    const sent = urls(send);
    expect(sent[0]).toBe("/kucoin-futures/api/v1/contracts/XBTUSDTM");
    expect(sent[1]).toMatch(
      /^\/kucoin-futures\/api\/v1\/kline\/query\?symbol=XBTUSDTM&granularity=15/,
    );
    expect(sent[2]).toBe("/kucoin/api/v1/timestamp");
    // The bars request keeps its abort signal.
    expect(send.mock.calls[1][1]).toHaveProperty("signal");
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("sends the KuCoin spot and Binance adapter requests through the function", async () => {
    const send = vi.fn(
      json({ data: [], symbols: [{ quotePrecision: 8 }], serverTime: 0 }),
    );
    const kucoin = getExchangeAdapter("KuCoin");
    const binance = getExchangeAdapter("Binance");

    await kucoin.fetchSymbolMeta("BTC-USDT", "https://api.kucoin.com", send);
    await kucoin.fetchBars(
      { symbol: "BTC-USDT", interval: "15m", from: 1, to: 2 },
      "https://api.kucoin.com",
      send,
    );
    await binance.fetchSymbolMeta("BTCUSDT", "https://api.binance.com", send);
    await binance.fetchServerTime("https://api.binance.com", send);

    expect(urls(send).map((url) => url.split("?")[0])).toEqual([
      "/kucoin/api/v1/symbols",
      "/kucoin/api/v1/market/candles",
      "/binance/api/v3/exchangeInfo",
      "/binance/api/v3/time",
    ]);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it("gets the KuCoin WebSocket token through the function", async () => {
    const send = vi.fn(
      json({
        code: "200000",
        data: {
          token: "t",
          instanceServers: [{ endpoint: "wss://ws.example/endpoint" }],
        },
      }),
    );

    await expect(
      SUPPORTED_EXCHANGES.kucoin.getWsUrl?.("XBTUSDTM", send),
    ).resolves.toBe("wss://ws.example/endpoint?token=t");
    expect(send).toHaveBeenCalledWith("/kucoin-futures/api/v1/bullet-public", {
      method: "POST",
    });
    expect(globalFetch).not.toHaveBeenCalled();
  });

  describe("TVChartContainer", () => {
    const datafeeds: any[] = [];

    beforeEach(() => {
      datafeeds.length = 0;
      vi.spyOn(widget.prototype, "onChartReady").mockImplementation(function (
        this: any,
        callback: () => void,
      ) {
        datafeeds.push(this._options.datafeed);
        callback();
      });
    });

    it("gives the datafeed the latest function without rebuilding the chart", async () => {
      const first = vi.fn(json({ data: 1_700_000_000_000 }));
      const second = vi.fn(json({ data: 1_700_000_100_000 }));
      const { rerender } = render(
        <TVChartContainer
          symbol="BTC-USDT"
          exchange="kucoin"
          fetchFn={first}
        />,
      );
      await waitFor(() => expect(datafeeds).toHaveLength(1));

      const times: number[] = [];
      await datafeeds[0].getServerTime((time: number) => times.push(time));

      rerender(
        <TVChartContainer
          symbol="BTC-USDT"
          exchange="kucoin"
          fetchFn={second}
        />,
      );
      await datafeeds[0].getServerTime((time: number) => times.push(time));

      expect(times).toEqual([1_700_000_000, 1_700_000_100]);
      expect(urls(first)).toEqual(["/kucoin/api/v1/timestamp"]);
      expect(urls(second)).toEqual(["/kucoin/api/v1/timestamp"]);
      expect(datafeeds).toHaveLength(1);
      expect(globalFetch).not.toHaveBeenCalled();
    });

    it("uses the global fetch when the component gets no function", async () => {
      globalFetch.mockImplementation(json({ data: 1_700_000_000_000 }));
      render(<TVChartContainer symbol="BTC-USDT" exchange="kucoin" />);
      await waitFor(() => expect(datafeeds).toHaveLength(1));

      await datafeeds[0].getServerTime(() => {});

      expect(urls(globalFetch)).toEqual(["/kucoin/api/v1/timestamp"]);
    });
  });
});
