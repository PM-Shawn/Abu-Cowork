import { describe, expect, it } from 'vitest';
import { compareHlc, createHlc } from './hlc';

describe('library hybrid logical clock', () => {
  it('orders concurrent file changes by physical time, counter and device', () => {
    const first = { time: 100, counter: 2, deviceId: 'desktop-a' };
    expect(compareHlc(first, { ...first, time: 101, counter: 0 })).toBeLessThan(0);
    expect(compareHlc(first, { ...first, counter: 3 })).toBeLessThan(0);
    expect(compareHlc(first, { ...first, deviceId: 'desktop-b' })).toBeLessThan(0);
    expect(compareHlc(first, first)).toBe(0);
  });

  it('corrects a desktop clock five minutes ahead using server time', () => {
    let desktopTime = 310_000;
    const desktop = createHlc('desktop-a', () => desktopTime);
    desktop.calibrate(10_000);
    desktopTime += 20;
    const edit = desktop.tick();
    expect(edit.time).toBe(10_020);
    expect(compareHlc(edit, { time: 10_030, counter: 0, deviceId: 'server' })).toBeLessThan(0);
  });

  it('advances past observed edits and survives the wall clock moving backwards', () => {
    let time = 100;
    const clock = createHlc('desktop-a', () => time);
    clock.observe({ time: 200, counter: 9, deviceId: 'desktop-b' });
    expect(clock.tick()).toEqual({ time: 200, counter: 10, deviceId: 'desktop-a' });
    time = 90;
    expect(clock.tick()).toEqual({ time: 200, counter: 11, deviceId: 'desktop-a' });
  });
});
