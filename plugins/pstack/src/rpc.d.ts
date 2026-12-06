import definition from "./rpc-schema.json" with { type: "json" };

export declare const PstackRpc: Readonly<typeof definition>;
export declare const UPSTREAM_REVISION: string;
export declare const release: {
  version: string;
  upstream: string;
  workerProtocol: number;
};
