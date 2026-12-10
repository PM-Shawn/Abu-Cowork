import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { environmentLimits, proxyEnvironment } from './driver';
import { dockerCreateArgs, dockerRuntimeArgs, taskRuntime } from './dockerDriver';
import { runscArgs } from './runscDriver';
import { decodeFrames, encodeFrame } from './frames';
import { permittedAddresses } from './egressProxy';

const gib = 2 ** 30;

describe('environment limits and launch arguments', () => {
  it('reserves one GiB for the host and caps each task at four GiB', () => {
    expect(environmentLimits(3 * gib)).toEqual({ cpus: 2, memoryBytes: 2 * gib, pids: 1024, upperBytes: 20 * gib });
    expect(environmentLimits(8 * gib).memoryBytes).toBe(4 * gib);
    for (const total of [0, gib, -1, NaN, Infinity, 1.5]) expect(() => environmentLimits(total)).toThrow();
  });
  it('uses persistent overlay writes and disables external networking', () => {
    expect(runscArgs('pause', 'task-1')).toEqual(['--root', '/run/abu-envctl/runsc', '--platform=systrap', '--network=none', '--overlay2=none', 'pause', 'task-1']);
    expect(runscArgs('create', 'task-1').slice(-4)).toEqual(['create', '--bundle', '/var/lib/abu/envs/task-1', 'task-1']);
    expect(runscArgs('delete', 'task-1').slice(-3)).toEqual(['delete', '--force', 'task-1']);
    expect(() => runscArgs('pause', '--help')).toThrow();
    expect(dockerRuntimeArgs).toContain('--overlay2=none');
    const args = dockerCreateArgs('task-1', 'runsc', 'v1', { kind: 'upload', id: 'files' }, 3 * gib, true);
    for (const option of ['--pids-limit=1024', '--network=none', '--cpus=2', '--memory=2147483648', '--memory-swap=2147483648', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--storage-opt=size=20g']) expect(args).toContain(option);
    expect(args.join(' ')).toContain('/var/lib/abu/workspaces/files');
    expect(args.join(' ')).toContain('/opt/abu-skills,readonly');
  });
  it('requires the selected runtime and mounts only the workspace subdirectory of a named volume', () => {
    expect(taskRuntime('runsc', ['runc', 'runsc'])).toBe('runsc');
    expect(() => taskRuntime('runsc', ['runc'])).toThrow();
    expect(() => taskRuntime('other', ['other'])).toThrow();
    const args = dockerCreateArgs('task-1', 'runc', 'v1', { kind: 'cloudFolder', id: 'shared' }, 8 * gib, false, { volume: 'abu-data' });
    expect(args).toContain('type=volume,src=abu-data,volume-subpath=cloud-folders/shared,dst=/workspace');
    expect(args).not.toContain('--storage-opt=size=20g');
  });
  it('sets both spellings for each proxy and enables Node fetch', () => {
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const) {
      expect(proxyEnvironment[key]).toBe(proxyEnvironment[key.toLowerCase() as keyof typeof proxyEnvironment]);
    }
    expect(proxyEnvironment.http_proxy).toBe('http://127.0.0.1:3128');
    expect(proxyEnvironment.NODE_USE_ENV_PROXY).toBe('1');
  });
});

describe('environment frames', () => {
  it('preserves partial headers, payloads and consecutive frames', () => {
    const frame = { channel: 1, id: 0x1020304, payload: Buffer.from('ok') };
    const bytes = encodeFrame(frame);
    expect(bytes.toString('hex')).toBe('0000000701010203046f6b');
    for (let n = 0; n < bytes.length; n++) {
      expect(decodeFrames(Buffer.concat([bytes, bytes.subarray(0, n)]))).toEqual({ frames: [frame], rest: bytes.subarray(0, n) });
    }
  });
  it('rejects invalid lengths and unknown channels', () => {
    for (const hex of ['00000000', 'ffffffff', '00000005ff00000001']) expect(() => decodeFrames(Buffer.from(hex, 'hex'))).toThrow();
  });
});

describe('egress address selection', () => {
  it('returns the validated numeric addresses for the outbound connection', () => {
    expect(permittedAddresses(['1.1.1.1', '2606:4700:4700::1111'], [])).toEqual(['1.1.1.1', '2606:4700:4700::1111']);
    expect(permittedAddresses(['::ffff:1.1.1.1'], [])).toEqual(['::ffff:1.1.1.1']);
  });
  it.each(['127.1.2.3', '169.254.169.254', '10.0.0.1', '172.22.3.2', '192.168.1.1', '::', '::1', 'fe80::1', 'fd00::1', '::ffff:a00:1', '8.8.8.7', 'localhost'])('rejects a DNS answer set containing %s', address => {
    expect(() => permittedAddresses(['1.1.1.1', address], ['8.8.8.0/24'])).toThrow();
  });
});

describe('environment image recipes', () => {
  it.each(['task', 'connector'])('runs %s as the environment user and sets every proxy', name => {
    const recipe = readFileSync(new URL(`../../image/${name}.Dockerfile`, import.meta.url), 'utf8');
    expect(recipe).toContain('USER abu');
    expect(recipe).toContain('ENTRYPOINT ["/usr/local/bin/envd"]');
    for (const key of Object.keys(proxyEnvironment)) expect(recipe).toContain(`${key}=`);
  });
});
