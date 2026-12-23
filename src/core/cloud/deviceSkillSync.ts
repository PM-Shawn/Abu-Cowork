import type { DeviceSkill } from '@abu/protocol';
import { SkillLoader } from '@/core/skill/loader';
import { pluginActivationRecordsReady, pluginOwnerForSkill } from '@/core/plugin/activationPolicy';
import { ENTERPRISE_MARKET_NAME } from '@/core/plugin/enterpriseMarket';
import { parsePluginKey } from '@/core/plugin/paths';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import { usePluginStore } from '@/stores/pluginStore';
import { CloudHostError, invokeCloud, isConnectionLoss } from './bridge';
import type { CloudConnection } from './connection';

/**
 * Sends the skills this computer has from its plugins and from `~/.agents/skills` to its server,
 * which the cloud tasks started here use. The whole list goes each time it changed: after a
 * connection, after a change of the skills or the plugins, and before a message starts a run.
 */

/** Uploads that go at once. */
const PARALLEL_UPLOADS = 4;
/** A file that changes while it is sent is missing again; the next change sends the list anew. */
const MAX_ROUNDS = 3;

export interface DeviceSkillFolder { source: DeviceSkill['source']; name: string; directory: string }

/**
 * The skills of the two kinds that count on this computer outside a project, in the order it
 * prefers them. Those of an organization's plugins stay here.
 */
export async function readDeviceSkillFolders(): Promise<DeviceSkillFolder[]> {
  // A loader of its own: the shared one holds the skills of the workspace in view.
  const loader = new SkillLoader();
  await loader.discoverWorkspaceSkills(null, undefined);
  return loader.getAvailableSkills().flatMap(({ name }) => {
    const skill = loader.getSkill(name);
    if (!skill || (skill.source !== 'standard' && skill.source !== 'plugin')) return [];
    const owner = skill.source === 'plugin' ? pluginOwnerForSkill(skill.skillDir) : undefined;
    if (owner && parsePluginKey(owner)?.marketplace === ENTERPRISE_MARKET_NAME) return [];
    return [{ source: skill.source, name, directory: skill.skillDir }];
  });
}

interface Sync {
  schedule(): void;
  /** Resolves once the list as it is now has been sent, or could not be. */
  upToDate(): Promise<void>;
}

const installed = new WeakSet<CloudConnection>();

function createSync(connection: CloudConnection): Sync {
  /** What the server confirmed, on which connection. */
  let sent: { hello: object; list: string } | undefined;
  let running: Promise<void> | undefined;
  let next: Promise<void> | undefined;

  async function send(): Promise<void> {
    const { server, status } = connection.getSnapshot();
    const hello = connection.connectionClock()?.hello;
    // Until the install records are read no plugin's skill counts, and the list would leave them all out.
    if (!server || status !== 'connected' || !hello?.capabilities?.includes('deviceSkills') || !pluginActivationRecordsReady()) return;
    const skills = await invokeCloud<DeviceSkill[]>('deviceSkills.list', {
      serverId: server.serverId, skills: await readDeviceSkillFolders(),
    });
    const list = JSON.stringify(skills);
    if (sent?.hello === hello && sent.list === list) return;
    const sizes = new Map(skills.flatMap(skill => skill.files.map(file => [file.sha256, file.size] as const)));
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const answer = await connection.call('deviceSkills.sync', { skills, clientRequestId: crypto.randomUUID() });
      if ('ok' in answer) {
        sent = { hello, list };
        return;
      }
      const missing = answer.missing.values();
      const upload = async () => {
        for (const sha256 of missing) {
          const header = await connection.call('deviceSkills.file.put', { sha256, size: sizes.get(sha256)!, clientRequestId: crypto.randomUUID() });
          const reply = await invokeCloud<{ ok: true } | { ok: false; reason: string }>('deviceSkills.upload', { serverId: server.serverId, sha256, header });
          if (!reply.ok) throw new Error(`Skill upload rejected: ${reply.reason}`);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, upload));
    }
    throw new Error('The skills changed while they were sent');
  }

  /** A task starts with the list the server has when this one cannot be sent. */
  const report = (error: unknown) => {
    if (isConnectionLoss(error)) return;
    console.error('[cloud] sending the skills of this computer failed', error instanceof CloudHostError ? error.code : '', error);
  };

  function upToDate(): Promise<void> {
    // One that has begun may have read the skills before the latest change.
    next ??= (running ?? Promise.resolve()).then(() => {
      next = undefined;
      running = send().then(undefined, report).finally(() => { running = undefined; });
      return running;
    });
    return next;
  }

  return { schedule: () => { void upToDate(); }, upToDate };
}

/** Keeps the list on the server the same as here for as long as the app runs. */
export function installDeviceSkillSync(connection: CloudConnection): () => void {
  if (installed.has(connection)) return () => {};
  installed.add(connection);
  const sync = createSync(connection);
  let hello = connection.connectionClock()?.hello;
  const stops = [
    connection.beforeRuns(sync.upToDate),
    connection.subscribe(() => {
      const now = connection.connectionClock()?.hello;
      if (now === hello) return;
      hello = now;
      if (now) sync.schedule();
    }),
    useDiscoveryStore.subscribe((state, previous) => { if (state.skills !== previous.skills) sync.schedule(); }),
    usePluginStore.subscribe((state, previous) => {
      if (state.activationByKey !== previous.activationByKey || state.activationReady !== previous.activationReady) sync.schedule();
    }),
  ];
  if (hello) sync.schedule();
  return () => {
    for (const stop of stops) stop();
    installed.delete(connection);
  };
}
