import { RpcErrorCode } from '@abu/protocol';

/** An expected refusal that reaches the client as a JSON-RPC error with this code. */
export class RpcFailure extends Error {
  readonly code: RpcErrorCode;

  constructor(code: RpcErrorCode, message: string) {
    super(message);
    this.name = 'RpcFailure';
    this.code = code;
  }
}

/** A refusal whose result may change when the same request is tried again. */
export class RetryableRpcFailure extends RpcFailure {}
