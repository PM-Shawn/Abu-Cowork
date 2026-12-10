import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { daemonOptionsFrom, programPaths } from './main';

const program = programPaths(pathToFileURL('/opt/abu/versions/1.2.0/bin/abu-server.mjs').href);

describe('daemon options', () => {
  it('finds the worker beside the server bundle and uses the program directory for resources', () => {
    expect(program).toEqual({
      workerPath: '/opt/abu/versions/1.2.0/bin/worker.mjs',
      resourceDir: '/opt/abu/versions/1.2.0',
    });
  });

  it('takes the environment image version from ABU_IMAGE_VERSION', () => {
    const options = daemonOptionsFrom({ ABU_IMAGE_VERSION: 'v1-d2-d0' }, {}, '1.2.0', program);
    expect(options.runs).toMatchObject({ imageVersion: 'v1-d2-d0', ...program });
  });

  it('refuses to start without an environment image version', () => {
    expect(() => daemonOptionsFrom({}, {}, '1.2.0', program)).toThrow('ABU_IMAGE_VERSION is not set');
  });

  it('reads the image version from the variable compose.yaml passes to the daemon', () => {
    const compose = parse(readFileSync(resolve('server/docker/compose.yaml'), 'utf8')) as {
      services: { abu: { environment: Record<string, string | null> } };
    };
    const env = Object.fromEntries(Object.keys(compose.services.abu.environment).map(name => [name, 'v1-d2-d0']));
    expect(daemonOptionsFrom(env, {}, '1.2.0', program).runs?.imageVersion).toBe('v1-d2-d0');
  });

  it('reads the image version from the variable the installer writes into the service and image.env', () => {
    const installer = readFileSync(resolve('server/install/install.sh'), 'utf8');
    expect(installer).toContain("printf 'ABU_IMAGE_VERSION=%s\\n' \"$image_version\" > \"$work/program/image.env\"");
    expect(installer).toMatch(/"Environment=[^"]* ABU_IMAGE_VERSION=\$image_version"/u);
    expect(daemonOptionsFrom({ ABU_IMAGE_VERSION: 'v1-d2-d0' }, {}, '1.2.0', program).runs?.imageVersion).toBe('v1-d2-d0');
  });
});
