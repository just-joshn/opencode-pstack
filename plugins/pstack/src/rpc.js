/**
 * Status and provisioned worker control. Clients import this contract without loading the server part, so this module
 * imports nothing from the implementation.
 * Worker control is served only at the recorded worker location to authenticated OpenCode API clients.
 *
 * OpenCode serves plugin RPC per location, so pass the session's location:
 * `client.rpc(PstackRpc).status({ sessionID }, { location: { directory } })`. Without it the call goes to the server's
 * default location, which under a managed background service has no pstack instance ("RPC is unavailable").
 */
import { Rpc } from "@opencode/plugin/rpc";
import manifest from "../package.json" with { type: "json" };
import definition from "./rpc-schema.json" with { type: "json" };

export const UPSTREAM_REVISION = "aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb";

export const release = {
  version: manifest.version,
  upstream: UPSTREAM_REVISION,
  workerProtocol: 1,
};

export const PstackRpc = Rpc.define(definition);
