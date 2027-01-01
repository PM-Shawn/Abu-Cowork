export interface CloudInputOrigin {
  serverId: string;
  deviceId: string;
  dataEpoch: string;
  conversationId: string;
}

export function sameCloudOrigin(a: CloudInputOrigin, b?: CloudInputOrigin): boolean {
  return a.serverId === b?.serverId && a.deviceId === b.deviceId && a.dataEpoch === b.dataEpoch && a.conversationId === b.conversationId;
}

let writableOrigin: (id: string) => CloudInputOrigin | undefined = () => undefined;

/** Only the desktop owns a writable copy of transferred inputs. */
export function setQueueOriginReader(read: typeof writableOrigin): void {
  writableOrigin = read;
}

export function canRunQueuedInput(id: string, input: { cloudOrigin?: CloudInputOrigin }): boolean {
  return !input.cloudOrigin || sameCloudOrigin(input.cloudOrigin, writableOrigin(id));
}
