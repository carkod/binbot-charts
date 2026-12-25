import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Datafeed from "../src/datafeed";
import { getExchangeAdapter } from "../src/exchangeAdapters";
import { SUPPORTED_EXCHANGES } from "../src/exchanges";
import { subscribeOnStream, unsubscribeFromStream } from "../src/streaming";

const { restApiUrl, wsUrl, name } = SUPPORTED_EXCHANGES.hyperliquid;

describe("Hyperliquid REST", () => {
  const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { type } = JSON.parse(String(init?.body));
    const answers: Record<string, unknown> = {
      meta: { universe: [{ name: "xyz:TSLA", szDecimals: 3 }] },
      candleSnapshot: [
        { t: 1000, o: "1", h: "3", l: "0.5", c: "2", v: "10", s: "xyz:TSLA" },
      ],
      exchangeStatus: { time: 1_700_000_000_000 },
    };
    return new Response(JSON.stringify(answers[type]));
  });
  const adapter = getExchangeAdapter(name);

  beforeEach(() => {
    send.mockClear();
  });

  it("reads price decimals from the market's own DEX", async () => {
    expect(await adapter.fetchSymbolMeta("xyz:TSLA", restApiUrl, send)).toEqual(
      { priceScale: 3 },
    );
    const [url, init] = send.mock.calls[0];
    expect(url).toBe("https://api.hyperliquid.xyz/info");
    expect(JSON.parse(String(init?.body))).toEqual({
      type: "meta",
      dex: "xyz",
    });
  });

  it("rejects a market Hyperliquid does not list", async () => {
    await expect(
      adapter.fetchSymbolMeta("XBTUSDCM", restApiUrl, send),
    ).rejects.toThrow("Unknown Hyperliquid market");
  });

  it("normalizes candles to open, high, low, close", async () => {
    const bars = await adapter.fetchBars(
      { symbol: "xyz:TSLA", interval: "15m", from: 1, to: 2 },
      restApiUrl,
      send,
    );
    expect(bars).toEqual([[1000, 1, 3, 0.5, 2, 10]]);
    expect(JSON.parse(String(send.mock.calls[0][1]?.body)).req).toEqual({
      coin: "xyz:TSLA",
      interval: "15m",
      startTime: 1000,
      endTime: 2000,
    });
  });
});

describe("Hyperliquid chart search and timeframes", () => {
  const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { dex } = JSON.parse(String(init?.body));
    const universe = dex
      ? [{ name: "xyz:TSLA" }]
      : [{ name: "BTC" }, { name: "TSTOLD", isDelisted: true }];
    return new Response(JSON.stringify({ universe }));
  });
  const feed = new Datafeed([], "15", SUPPORTED_EXCHANGES.hyperliquid, send);

  it("finds live markets on both DEXs by their exact names", async () => {
    const found = vi.fn();
    await feed.searchSymbols("ts", "", "", found);

    expect(found.mock.calls[0][0]).toEqual([
      expect.objectContaining({ symbol: "xyz:TSLA", ticker: "xyz:TSLA" }),
    ]);
  });

  it("offers only the timeframes Hyperliquid serves", async () => {
    const ready = vi.fn();
    await feed.onReady(ready);

    const { supported_resolutions, exchanges } = ready.mock.calls[0][0];
    expect(supported_resolutions).toContain("240");
    for (const missing of ["1S", "360", "12M"]) {
      expect(supported_resolutions).not.toContain(missing);
    }
    expect(exchanges.map((exchange: any) => exchange.name)).toEqual([name]);
  });
});

describe("Hyperliquid candle stream", () => {
  const sockets: any[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    constructor(public url: string) {
      sockets.push(this);
    }
  }

  beforeEach(() => vi.stubGlobal("WebSocket", FakeSocket));
  afterEach(() => vi.unstubAllGlobals());

  it("follows the chart's resolution and unsubscribes", () => {
    const onBar = vi.fn();
    // A HIP-3 coin that ends in M must not be taken for a KuCoin contract.
    const coin = "xyz:XOM";
    subscribeOnStream(
      { name: coin },
      "240",
      onBar,
      "uid",
      vi.fn(),
      "1h",
      wsUrl,
      name,
    );
    const [socket] = sockets;
    socket.onopen();
    const subscription = { type: "candle", coin, interval: "4h" };
    expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({
      method: "subscribe",
      subscription,
    });

    const data = { t: 5, s: coin, i: "4h", o: "1", h: "3", l: "0.5", c: "2" };
    socket.onmessage({
      data: JSON.stringify({ channel: "candle", data: { ...data, v: "7" } }),
    });
    socket.onmessage({ data: JSON.stringify({ channel: "pong" }) });
    expect(onBar).toHaveBeenCalledExactlyOnceWith({
      time: 5,
      open: 1,
      high: 3,
      low: 0.5,
      close: 2,
      volume: 7,
    });

    unsubscribeFromStream("uid");
    expect(JSON.parse(socket.send.mock.calls[1][0])).toEqual({
      method: "unsubscribe",
      subscription,
    });
    expect(socket.close).toHaveBeenCalled();
  });

  it("closes the old timeframe's own socket on a switch", () => {
    vi.useFakeTimers();
    sockets.length = 0;
    const subscribe = (resolution: string, uid: string) =>
      subscribeOnStream(
        { name: "BTC" },
        resolution,
        vi.fn(),
        uid,
        vi.fn(),
        "1h",
        wsUrl,
        name,
      );

    // TradingView subscribes the new timeframe before it releases the old one.
    subscribe("60", "hour");
    subscribe("240", "four-hour");
    const [hour, fourHour] = sockets;
    hour.onopen();
    fourHour.onopen();
    unsubscribeFromStream("hour");

    expect(JSON.parse(hour.send.mock.calls.at(-1)[0])).toEqual({
      method: "unsubscribe",
      subscription: { type: "candle", coin: "BTC", interval: "1h" },
    });
    expect(hour.close).toHaveBeenCalled();
    expect(fourHour.close).not.toHaveBeenCalled();
    hour.onclose({});
    vi.advanceTimersByTime(3000);
    expect(sockets).toHaveLength(2);

    // The channel that stays reconnects, then stops when it is released.
    fourHour.onclose({});
    vi.advanceTimersByTime(3000);
    expect(sockets).toHaveLength(3);
    unsubscribeFromStream("four-hour");
    expect(sockets[2].close).toHaveBeenCalled();
    vi.useRealTimers();
  });
});
