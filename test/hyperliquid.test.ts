import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
});
