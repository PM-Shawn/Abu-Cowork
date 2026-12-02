import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  isValidNativeHelperIdentity,
  planWindowsDragFit,
  requiredNativeHelperCommands,
  WINDOWS_DRAG_DELTA,
} from './electron-packaged-smoke-contract.mjs';
import { findPackagedResourceDifference } from './electron-packaged-smoke.mjs';

function assertDraggable(plan, workArea) {
  assert.ok(plan.bounds.x >= workArea.x, 'fitted window starts left of the work area');
  assert.ok(plan.bounds.y >= workArea.y, 'fitted window starts above the work area');
  assert.ok(
    plan.bounds.x + plan.bounds.width + WINDOWS_DRAG_DELTA.x
      <= workArea.x + workArea.width,
    'fitted window leaves no room to drag right',
  );
  assert.ok(
    plan.bounds.y + plan.bounds.height + WINDOWS_DRAG_DELTA.y
      <= workArea.y + workArea.height,
    'fitted window leaves no room to drag down',
  );
}

function helloResponse(platform, supportedCommands) {
  return {
    id: 1,
    result: {
      protocol_version: 2,
      binary_version: '0.0.1',
      platform,
      started_at_ms: 1,
      supported_commands: supportedCommands,
      capabilities: {
        transport: 'ndjson-stdio',
        request_serialization: 'host',
        accessibility: platform === 'windows' ? 'windows-uia' : 'axui-element',
        screen_capture: platform === 'windows' ? 'wgc-monitor' : 'xcap',
        input: platform === 'windows' ? 'sendinput-guarded' : 'enigo',
        physical_input_monitoring: platform === 'windows',
      },
    },
  };
}

test('Windows handshake requires only commands implemented by the Windows helper', () => {
  const commands = requiredNativeHelperCommands('win32');
  assert.deepEqual(commands, [
    'health',
    'mouse_click',
    'capture_screen',
    'list_windows',
    'ax_snapshot',
    'mouse_drag',
  ]);
  assert.equal(
    isValidNativeHelperIdentity(
      helloResponse('windows', ['hello', ...commands]),
      0,
      'win32',
    ),
    true,
  );
});

test('macOS handshake additionally requires identity and AX commands', () => {
  const commonOnly = ['hello', ...requiredNativeHelperCommands('win32')];
  assert.equal(
    isValidNativeHelperIdentity(helloResponse('macos', commonOnly), 0, 'darwin'),
    false,
  );
  assert.equal(
    isValidNativeHelperIdentity(
      helloResponse('macos', ['hello', ...requiredNativeHelperCommands('darwin')]),
      0,
      'darwin',
    ),
    true,
  );
});

test('a window centred off a small display is moved into the work area', () => {
  // The CI display: a 1200x800 window centred on a 1024x728 work area starts
  // at (-88, -36), which puts its title-bar lane above the top of the screen.
  const workArea = { x: 0, y: 0, width: 1024, height: 728 };
  const plan = planWindowsDragFit({ x: -88, y: -36, width: 1200, height: 800 }, workArea);
  assert.equal(plan.fits, false);
  assert.deepEqual(plan.bounds, { x: 16, y: 16, width: 960, height: 680 });
  assertDraggable(plan, workArea);
});

test('a window that already has room to drag is left where it is', () => {
  const workArea = { x: 0, y: 0, width: 2560, height: 1400 };
  const bounds = { x: 680, y: 300, width: 1200, height: 800 };
  const plan = planWindowsDragFit(bounds, workArea);
  assert.equal(plan.fits, true);
  assert.deepEqual(plan.bounds, bounds);
});

test('a window flush against the work area edge is pulled back inside', () => {
  const workArea = { x: 0, y: 0, width: 1440, height: 900 };
  const plan = planWindowsDragFit({ x: 240, y: 100, width: 1200, height: 800 }, workArea);
  assert.equal(plan.fits, false);
  assertDraggable(plan, workArea);
});

test('the fit follows a work area that does not start at the origin', () => {
  // A taskbar docked left and a second display left of the primary one.
  const workArea = { x: -1920, y: 48, width: 1848, height: 1032 };
  const plan = planWindowsDragFit({ x: -2200, y: 20, width: 1200, height: 800 }, workArea);
  assert.equal(plan.fits, false);
  assert.deepEqual(plan.bounds, { x: -1904, y: 64, width: 1200, height: 800 });
  assertDraggable(plan, workArea);
});

test('handshake still fails closed on protocol or process failure', () => {
  const response = helloResponse('windows', requiredNativeHelperCommands('win32'));
  assert.equal(isValidNativeHelperIdentity(response, 1, 'win32'), false);
  response.result.protocol_version = 1;
  assert.equal(isValidNativeHelperIdentity(response, 0, 'win32'), false);
});

test('packaged resources permit re-signing only the two expected Sharp binaries', {
  skip: process.platform !== 'darwin',
}, (t) => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const workRoot = path.join(repoRoot, '.agent');
  fs.mkdirSync(workRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(workRoot, 'packaged-sharp-signature-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const release = path.join(root, 'release');
  const e2e = path.join(root, 'e2e');
  const scope = path.join('app.asar.unpacked', 'node_modules', '@img');
  const arch = process.arch;
  const sharp = path.join(`sharp-darwin-${arch}`, 'lib', `sharp-darwin-${arch}-0.35.5.node`);
  const vips = path.join(`sharp-libvips-darwin-${arch}`, 'lib', 'libvips-cpp.8.18.7.dylib');

  const copyResource = (source, relativePath, destination) => {
    const target = path.join(destination, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    return target;
  };

  for (const file of [sharp, vips]) {
    const original = path.join(repoRoot, 'node_modules', '@img', file);
    const releaseCopy = copyResource(original, path.join(scope, file), release);
    copyResource(original, path.join(scope, file), e2e);
    execFileSync('/usr/bin/codesign', [
      '--force', '--sign', '-', '--identifier', 'com.abu.packaged-smoke.signature-test', releaseCopy,
    ], { stdio: 'pipe' });
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', releaseCopy], { stdio: 'pipe' });
    assert.equal(fs.readFileSync(releaseCopy).equals(fs.readFileSync(original)), false, file);
  }
  assert.equal(findPackagedResourceDifference(release, e2e), null);

  const unrelated = path.join(scope, path.dirname(sharp), 'other.node');
  copyResource(path.join(release, scope, sharp), unrelated, release);
  copyResource(path.join(e2e, scope, sharp), unrelated, e2e);
  assert.deepEqual(findPackagedResourceDifference(release, e2e), {
    path: unrelated, reason: 'file SHA-256 differs',
  });
  fs.unlinkSync(path.join(release, unrelated));
  fs.unlinkSync(path.join(e2e, unrelated));

  const otherArch = arch === 'arm64' ? 'x64' : 'arm64';
  const wrongArch = path.join(scope, `sharp-darwin-${otherArch}`, 'lib', `sharp-darwin-${otherArch}-0.35.5.node`);
  copyResource(path.join(release, scope, sharp), wrongArch, release);
  copyResource(path.join(e2e, scope, sharp), wrongArch, e2e);
  assert.deepEqual(findPackagedResourceDifference(release, e2e), {
    path: wrongArch, reason: 'Mach-O differs beyond the allowed signature change',
  });
  fs.unlinkSync(path.join(release, wrongArch));
  fs.unlinkSync(path.join(e2e, wrongArch));

  const e2eSharp = path.join(e2e, scope, sharp);
  const fatSharp = path.join(root, 'fat-sharp.node');
  execFileSync('/usr/bin/lipo', ['-create', e2eSharp, '-output', fatSharp]);
  assert.match(execFileSync('/usr/bin/lipo', ['-info', fatSharp], { encoding: 'utf8' }), /Architectures in the fat file/);
  for (const target of [path.join(release, scope, sharp), e2eSharp]) {
    const original = fs.readFileSync(target);
    const originalMode = fs.statSync(target).mode & 0o777;
    fs.copyFileSync(fatSharp, target);
    fs.chmodSync(target, originalMode);
    assert.deepEqual(findPackagedResourceDifference(release, e2e), {
      path: path.join(scope, sharp), reason: 'Mach-O differs beyond the allowed signature change',
    });
    fs.writeFileSync(target, original);
  }

  const originalMode = fs.statSync(e2eSharp).mode & 0o777;
  fs.chmodSync(e2eSharp, originalMode ^ 0o100);
  assert.deepEqual(findPackagedResourceDifference(release, e2e), {
    path: path.join(scope, sharp), reason: 'file mode differs',
  });
  fs.chmodSync(e2eSharp, originalMode);

  fs.copyFileSync(path.join(e2e, scope, vips), e2eSharp);
  fs.chmodSync(e2eSharp, originalMode);
  assert.deepEqual(findPackagedResourceDifference(release, e2e), {
    path: path.join(scope, sharp), reason: 'Mach-O differs beyond the allowed signature change',
  });
});
