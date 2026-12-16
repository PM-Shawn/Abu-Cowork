import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import QRCode from 'qrcode';
import { DEFAULT_ADMIN_SOCKET, WORKER_FILENAME, daemonOptionsFrom, startDaemon } from '../daemon/main';
import { IDEMPOTENCY_TTL_MS } from '../link/idempotency';
import { adminCall, AdminUnavailableError } from './adminClient';

declare const __ABU_SERVER_VERSION__: string;

const USAGE = [
  '用法：',
  '  abu pair                    生成新的配对码，之前的配对码作废',
  '  abu pair --print-current    显示当前有效的配对码',
  '  abu devices list            列出已配对的设备',
  '  abu devices remove <编号>   移除设备',
  '  abu status [--wait]         查看服务器状态；--wait 等待服务器就绪',
  '  abu config set relay <地址> 使用自己部署的连接服务',
  '  abu storage usage           查看占用空间',
  '  abu update status|start|now|cancel   查看或管理云端更新',
  '  abu backup create|list      创建备份或查看自动备份',
  '  abu backup restore <文件>   从标准输入读取 age 身份并恢复备份',
  '  abu backup undo             撤销恢复',
  '  abu daemon                  运行服务器（由系统服务启动）',
  '  abu daemon --admin-group <组名>  指定管理套接字的用户组，默认使用 abu',
  '',
  '选项：--data-dir <目录>、--admin-socket <路径>、--admin-group <组名>、--port <端口>；也可以用环境变量 ABU_DATA_DIR、ABU_ADMIN_SOCKET、ABU_ADMIN_GROUP、ABU_PORT。',
].join('\n');

const WAIT_LIMIT_MS = 120_000;
const WAIT_STEP_MS = 1_000;

function formatTime(ms: number | null): string {
  return ms === null ? '从未连接' : new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

async function printCode(code: { code: string; expiresAt: number }): Promise<void> {
  const qr = await QRCode.toString(code.code, { type: 'terminal', small: true });
  process.stdout.write(`配对码：${code.code}\n\n${qr}\n`);
  process.stdout.write(`在电脑上的阿布里打开「连接服务器」，填写这个配对码。配对码 ${formatTime(code.expiresAt)} 前有效，只能使用一次。\n`);
}

async function waitForDaemon(socket: string): Promise<unknown> {
  const started = Date.now();
  for (;;) {
    try {
      return await adminCall(socket, 'status');
    } catch (error) {
      if (!(error instanceof AdminUnavailableError) || Date.now() - started > WAIT_LIMIT_MS) throw error;
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
    }
  }
}

export function resolveWorkerPath(baseUrl = import.meta.url): string {
  return fileURLToPath(new URL(`./${WORKER_FILENAME}`, baseUrl));
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      'admin-socket': { type: 'string' },
      'admin-group': { type: 'string' },
      port: { type: 'string' },
      'print-current': { type: 'boolean' },
      wait: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const socket = values['admin-socket'] ?? process.env.ABU_ADMIN_SOCKET ?? DEFAULT_ADMIN_SOCKET;
  const [command, sub, argument, value] = positionals;

  if (values.help || command === undefined) {
    process.stdout.write(`${USAGE}\n`);
    return values.help ? 0 : 1;
  }

  switch (command) {
    case 'daemon': {
      const daemon = await startDaemon(daemonOptionsFrom(process.env, {
        dataDir: values['data-dir'], adminSocket: values['admin-socket'], adminGroup: values['admin-group'], port: values.port,
      }, __ABU_SERVER_VERSION__, resolveWorkerPath()));
      const stop = () => { void daemon.stop().then(() => process.exit(0)); };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      const status = daemon.services();
      process.stdout.write(`阿布服务器已启动：EndpointId ${status.identity.endpointId}\n`);
      return new Promise<number>(() => {});
    }
    case 'pair': {
      const code = await adminCall(socket, values['print-current'] ? 'pair.current' : 'pair.new') as { code: string; expiresAt: number } | null;
      if (code === null) {
        process.stdout.write('现在没有有效的配对码。运行 abu pair 生成新的配对码。\n');
        return 1;
      }
      await printCode(code);
      return 0;
    }
    case 'devices': {
      if (sub === 'list') {
        const devices = await adminCall(socket, 'devices.list') as Array<{ deviceId: string; name: string; type: string; lastSeenAt: number | null; connected: boolean }>;
        if (devices.length === 0) process.stdout.write('还没有配对的设备。\n');
        for (const device of devices) {
          process.stdout.write(`${device.deviceId}  ${device.name}  ${device.type}  ${device.connected ? '在线' : `最近在线：${formatTime(device.lastSeenAt)}`}\n`);
        }
        return 0;
      }
      if (sub === 'remove' && argument) {
        await adminCall(socket, 'devices.remove', { deviceId: argument });
        process.stdout.write('已移除这台设备，它的连接已断开。\n');
        return 0;
      }
      break;
    }
    case 'status': {
      const status = values.wait ? await waitForDaemon(socket) : await adminCall(socket, 'status');
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      return 0;
    }
    case 'storage':
    case 'backup':
    case 'update': {
      let result: unknown;
      if (command === 'storage' && sub === 'usage') result = await adminCall(socket, 'storage.usage');
      else if (command === 'update' && sub === 'status') result = await adminCall(socket, 'update.status');
      else if (command === 'update' && sub === 'cancel') result = await adminCall(socket, 'update.cancel');
      else if (command === 'update' && (sub === 'start' || sub === 'now')) result = await adminCall(socket, 'update.start', { mode: sub === 'now' ? 'now' : 'whenIdle' });
      else if (command === 'backup' && sub === 'create') result = await adminCall(socket, 'backup.create');
      else if (command === 'backup' && sub === 'list') result = await adminCall(socket, 'backup.list');
      else if (command === 'backup' && sub === 'undo') result = await adminCall(socket, 'backup.undoRestore');
      else if (command === 'backup' && sub === 'restore' && argument) {
        if (process.stdin.isTTY) throw new Error('请通过标准输入提供 age 身份');
        let input = '';
        for await (const chunk of process.stdin) {
          input += chunk.toString();
          if (input.length > 256) throw new Error('age 身份格式错误');
        }
        result = await adminCall(socket, 'backup.restore', { file: resolve(argument), identity: input.trim() });
      } else break;
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (command === 'backup' && sub === 'create') {
        // A manual backup stays on the server only as long as its answer is kept (`pruneManualBackups`).
        // The note goes to standard error, so standard output stays one JSON document for scripts.
        const hours = IDEMPOTENCY_TTL_MS / 3_600_000;
        process.stderr.write(`备份文件保存在 ${(result as { path: string }).path}。服务器会在 ${hours} 小时后删除这份文件，请在那之前把它复制到别的地方。\n`);
      }
      return 0;
    }
    case 'config': {
      if (sub === 'set' && argument === 'relay' && value) {
        const result = await adminCall(socket, 'config.setRelay', { url: value }) as { relay: string };
        process.stdout.write(`已改用连接服务 ${result.relay}\n`);
        return 0;
      }
      break;
    }
  }
  process.stdout.write(`${USAGE}\n`);
  return 1;
}
