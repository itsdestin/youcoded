// The JSON-RPC shapes the Agent Client Protocol (agentclientprotocol.com) puts on the wire.

export type JsonRpcId = string | number;
interface JsonRpcError { code: number; message: string; data?: unknown }
export interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcError;
}

export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(`ACP ${code}: ${message}`);
    this.name = 'AcpRpcError';
  }
}
