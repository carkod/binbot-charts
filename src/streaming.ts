import {
  EXCHANGE_BINANCE,
  EXCHANGE_HYPERLIQUID,
  EXCHANGE_KUCOIN,
} from "./exchanges";
import {
  isKucoinFutures,
  mapKuCoinFuturesGranularity,
  resolutionToInterval,
} from "./exchangeAdapters";

interface Subscription {
  resolution: string;
  handlers: { id: string; callback: (bar: any) => void }[];
  request: SubscriptionRequest;
  unsubscribeRequest: SubscriptionRequest;
  // The socket and timers that belong to this channel only
  socket?: WebSocket;
  pingInterval?: number;
  reconnectTimeout?: number;
}

const channelToSubscription = new Map<string, Subscription>();

interface StreamingConfig {
  wsUrl: string;
  exchange: string;
}

interface HyperliquidCandleSubscription {
  type: "candle";
  coin: string;
  interval: string;
}

interface SubscriptionRequest {
  method?: string;
  subscription?: HyperliquidCandleSubscription;
  params?: string[];
  id?: number;
  type?: string;
  topic?: string;
  privateChannel?: boolean;
  response?: boolean;
}

function setupSocket(channel: string, config: StreamingConfig) {
  const item = channelToSubscription.get(channel);
  if (!item) return;
  const socket: WebSocket = new WebSocket(config.wsUrl);
  item.socket = socket;

  const ping = (milliseconds: number, message: () => object) => {
    window.clearInterval(item.pingInterval);
    item.pingInterval = window.setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(message()));
      }
    }, milliseconds);
  };

  socket.onopen = () => {
    console.log("[socket] Connected");
    socket.send(JSON.stringify(item.request));

    if (config.exchange === EXCHANGE_KUCOIN) {
      // KuCoin expects a ping every 20 seconds.
      ping(20000, () => ({ id: Date.now(), type: "ping" }));
    } else if (config.exchange === EXCHANGE_HYPERLIQUID) {
      // Hyperliquid closes a connection after 60 seconds without a message.
      ping(50000, () => ({ method: "ping" }));
    }
  };

  socket.onclose = (reason) => {
    console.log("[socket] Disconnected:", reason);
    window.clearInterval(item.pingInterval);

    // Reconnect only if this channel still has its subscription
    if (channelToSubscription.get(channel) === item) {
      console.log("[socket] Reconnecting in 3 seconds...");
      item.reconnectTimeout = window.setTimeout(
        () => setupSocket(channel, config),
        3000,
      );
    }
  };

  socket.onerror = (error) => {
    console.log("[socket] Error:", error);
  };

  socket.onmessage = (e) => {
    const data = JSON.parse(e.data);

    // Handle KuCoin pong response
    if (data.type === "pong") {
      return;
    }

    // Parse based on exchange
    if (config.exchange === EXCHANGE_BINANCE) {
      parseBinanceMessage(data);
    } else if (config.exchange === EXCHANGE_KUCOIN) {
      parseKuCoinMessage(data);
    } else if (config.exchange === EXCHANGE_HYPERLIQUID) {
      parseHyperliquidMessage(data);
    }
  };
}

function parseBinanceMessage(data: any) {
  if (data.e == undefined) {
    // skip all non-TRADE events
    return;
  }
  const {
    s: symbol,
    t: startTime,
    i: interval,
    o: open,
    c: close,
    h: high,
    l: low,
    v: volume,
  } = data.k;

  const channelString = `${symbol.toLowerCase()}@kline_${interval}`;
  const subscriptionItem = channelToSubscription.get(channelString);
  if (subscriptionItem === undefined) {
    return;
  }
  const bar = {
    time: startTime,
    open: open,
    high: high,
    low: low,
    close: close,
    volume: volume,
  };
  // send data to every subscriber of that symbol
  subscriptionItem.handlers.forEach((handler) => handler.callback(bar));
}

function parseKuCoinMessage(data: any) {
  // KuCoin WebSocket message structure
  if (data.type !== "message" || !data.data) {
    return;
  }

  const candlesData = data.data.candles;
  if (!candlesData) {
    return;
  }

  // KuCoin candle format: single string "time,open,close,high,low,volume,turnover"
  // or array format depending on the endpoint
  let candleArray: string[];
  if (typeof candlesData === "string") {
    candleArray = candlesData.split(",");
  } else if (Array.isArray(candlesData)) {
    // If it's already an array, use it directly
    candleArray = candlesData;
  } else {
    return;
  }

  // KuCoin candle format: [time, open, close, high, low, volume, turnover]
  const [timestamp, open, close, high, low, volume] = candleArray;

  const channelString = data.topic; // KuCoin uses topic for channel identification
  const subscriptionItem = channelToSubscription.get(channelString);
  if (subscriptionItem === undefined) {
    return;
  }

  const bar = {
    time: parseInt(timestamp) * 1000, // KuCoin uses seconds, convert to milliseconds
    open: parseFloat(open),
    high: parseFloat(high),
    low: parseFloat(low),
    close: parseFloat(close),
    volume: parseFloat(volume),
  };

  // send data to every subscriber of that symbol
  subscriptionItem.handlers.forEach((handler) => handler.callback(bar));
}

function hyperliquidChannel(coin: string, interval: string): string {
  return `candle:${interval}:${coin}`;
}

function parseHyperliquidMessage(message: any) {
  if (message.channel !== "candle") return;
  const candle = message.data;
  const subscriptionItem = channelToSubscription.get(
    hyperliquidChannel(candle.s, candle.i),
  );
  if (subscriptionItem === undefined) return;
  const bar = {
    time: candle.t,
    open: Number(candle.o),
    high: Number(candle.h),
    low: Number(candle.l),
    close: Number(candle.c),
    volume: Number(candle.v),
  };
  subscriptionItem.handlers.forEach((handler) => handler.callback(bar));
}

export function subscribeOnStream(
  symbolInfo,
  resolution,
  onRealtimeCallback,
  subscribeUID,
  onResetCacheNeededCallback,
  interval,
  wsUrl: string,
  exchange: string = EXCHANGE_BINANCE,
) {
  let channelString: string;
  let subscription: HyperliquidCandleSubscription | undefined;
  if (exchange === EXCHANGE_HYPERLIQUID) {
    subscription = {
      type: "candle",
      coin: symbolInfo.name,
      interval: resolutionToInterval(resolution),
    };
    channelString = hyperliquidChannel(
      subscription.coin,
      subscription.interval,
    );
  } else if (exchange === EXCHANGE_BINANCE) {
    channelString = `${symbolInfo.name.toLowerCase()}@kline_${interval}`;
  } else if (isKucoinFutures(symbolInfo.name)) {
    // KuCoin Futures: /contractMarket/candle:{symbol}_{granularity_in_minutes}
    const granularity = mapKuCoinFuturesGranularity(interval);
    channelString = `/contractMarket/candle:${symbolInfo.name}_${granularity}`;
  } else {
    // KuCoin Spot
    channelString = `/market/candles:${symbolInfo.name}_${interval}`;
  }

  const handler = {
    id: subscribeUID,
    callback: onRealtimeCallback,
  };
  const existing = channelToSubscription.get(channelString);
  if (existing) {
    // already subscribed to the channel, use the existing subscription
    existing.handlers.push(handler);
    return;
  }

  const kucoinRequest = (type: string): SubscriptionRequest => ({
    id: Date.now(),
    type,
    topic: channelString,
    privateChannel: false,
    response: true,
  });
  const [request, unsubscribeRequest]: SubscriptionRequest[] = subscription
    ? [
        { method: "subscribe", subscription },
        { method: "unsubscribe", subscription },
      ]
    : exchange === EXCHANGE_BINANCE
      ? [
          { method: "SUBSCRIBE", params: [channelString], id: 1 },
          { method: "UNSUBSCRIBE", params: [channelString], id: 1 },
        ]
      : [kucoinRequest("subscribe"), kucoinRequest("unsubscribe")];

  channelToSubscription.set(channelString, {
    resolution,
    handlers: [handler],
    request,
    unsubscribeRequest,
  });
  setupSocket(channelString, { wsUrl, exchange });
}

export function unsubscribeFromStream(subscriberUID) {
  // find a subscription with id === subscriberUID
  for (const [channelString, item] of channelToSubscription) {
    const handlerIndex = item.handlers.findIndex(
      (handler) => handler.id === subscriberUID,
    );
    if (handlerIndex === -1) continue;

    // remove from handlers
    item.handlers.splice(handlerIndex, 1);
    if (item.handlers.length > 0) return;

    // unsubscribe from the channel, if it was the last handler
    console.log(
      "[unsubscribeBars]: Unsubscribe from streaming. Channel:",
      channelString,
    );
    // Removed before the close, so that the socket does not reconnect
    channelToSubscription.delete(channelString);
    window.clearInterval(item.pingInterval);
    window.clearTimeout(item.reconnectTimeout);
    if (item.socket?.readyState === WebSocket.OPEN) {
      item.socket.send(JSON.stringify(item.unsubscribeRequest));
    }
    item.socket?.close();
    return;
  }
}
