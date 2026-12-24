import { RpcErrorCode } from '@abu/protocol';
import { RpcFailure } from './rpcFailure';
import type { MethodContext } from './session';

/** Server management (space, backups, updates, settings) answers paired desktops only. */
export function requireDesktop({ device }: MethodContext): string {
  if (device.type !== 'desktop') throw new RpcFailure(RpcErrorCode.invalidRequest, 'Server management requires a paired desktop');
  return device.deviceId;
}
