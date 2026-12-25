// Exchange enum for type-safe exchange selection
export enum Exchange {
  BINANCE = "binance",
  KUCOIN = "kucoin",
  HYPERLIQUID = "hyperliquid",
}

// Exchange name constants for consistency
const EXCHANGE_BINANCE = "Binance";
const EXCHANGE_KUCOIN = "KuCoin";
const EXCHANGE_HYPERLIQUID = "Hyperliquid";

export interface ExchangeConfig {
  name: string;
  value: string;
  restApiUrl: string;
  wsUrl: string;
  // KuCoin requires dynamic WebSocket URL, so this can be a function
  getWsUrl?: (symbol?: string, fetchFn?: FetchFn) => Promise<string>;
}

import { makeApiRequest, type FetchFn } from "./helpers";

export const SUPPORTED_EXCHANGES: Record<string, ExchangeConfig> = {
  binance: {
    name: EXCHANGE_BINANCE,
    value: EXCHANGE_BINANCE,
    restApiUrl: "https://api.binance.com",
    wsUrl: "wss://stream.binance.com:9443/ws",
  },
  kucoin: {
    name: EXCHANGE_KUCOIN,
    value: EXCHANGE_KUCOIN,
    restApiUrl: "https://api.kucoin.com",
    wsUrl: "", // Will be fetched dynamically
    getWsUrl: async (symbol?: string, fetchFn?: FetchFn) => {
      // Determine whether to use spot or futures bullet endpoint
      const isFutures = symbol?.endsWith("M");
      const apiBase = isFutures
        ? "https://api-futures.kucoin.com"
        : "https://api.kucoin.com";
      try {
        const data = await makeApiRequest(
          "api/v1/bullet-public",
          apiBase,
          { method: "POST" },
          fetchFn,
        );
        if (data.code === "200000" && data.data?.instanceServers?.length > 0) {
          const server = data.data.instanceServers[0];
          return `${server.endpoint}?token=${data.data.token}`;
        }
        throw new Error("Failed to get KuCoin WebSocket URL: Invalid response");
      } catch (error: any) {
        throw Object.assign(
          new Error(
            `Failed to get KuCoin WebSocket URL: ${error?.message || String(error)}`,
          ),
          { cause: error },
        );
      }
    },
  },
  hyperliquid: {
    name: EXCHANGE_HYPERLIQUID,
    value: EXCHANGE_HYPERLIQUID,
    // Hyperliquid allows browser requests from any origin, so no proxy is used.
    restApiUrl: "https://api.hyperliquid.xyz",
    wsUrl: "wss://api.hyperliquid.xyz/ws",
  },
};

export type ExchangeName = keyof typeof SUPPORTED_EXCHANGES;

// Export exchange name constants for use in other modules
export { EXCHANGE_BINANCE, EXCHANGE_KUCOIN, EXCHANGE_HYPERLIQUID };
