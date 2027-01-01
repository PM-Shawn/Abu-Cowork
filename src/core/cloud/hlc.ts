export interface Hlc {
  time: number;
  counter: number;
  deviceId: string;
}

export function compareHlc(a: Hlc, b: Hlc): number {
  return a.time - b.time || a.counter - b.counter
    || (a.deviceId < b.deviceId ? -1 : Number(a.deviceId > b.deviceId));
}

export function createHlc(deviceId: string, now: () => number, restored?: Hlc, initialCorrection = 0) {
  let latest = restored;
  let correction = initialCorrection;
  return {
    calibrate(serverTime: number) {
      correction = serverTime - now();
      return correction;
    },
    latest: () => latest,
    observe(remote: Hlc) {
      if (!latest || compareHlc(remote, latest) > 0) latest = remote;
    },
    tick(localTime = now()): Hlc {
      const time = Math.max(0, localTime + correction);
      latest = latest && latest.time >= time
        ? { time: latest.time, counter: latest.counter + 1, deviceId }
        : { time, counter: 0, deviceId };
      return latest;
    },
  };
}
