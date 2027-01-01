import type { ReactNode } from 'react';
import ChangedFilesCard from '@/components/chat/ChangedFilesCard';
import { Disclosure } from '@/components/ds/disclosure';
import { format, useI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import type { CloudWriteBackTurn } from '@/stores/cloudTaskStore';

/** What a write-back did besides changing files: cloud versions saved aside, files kept, files left in the cloud. */
function notesOf(t: TranslationDict, turn: CloudWriteBackTurn): ReactNode {
  const lines = [
    ...Object.entries(turn.asideNames).map(([name, aside]) => ({ key: `aside:${name}`, text: format(t.cloud.savedAsideNotice, { name, aside }) })),
    ...turn.keptFiles.map((name) => ({ key: `kept:${name}`, text: format(t.cloud.keptFileNotice, { name }) })),
  ];
  const excluded = turn.excluded ?? [];
  if (lines.length === 0 && excluded.length === 0) return null;
  return (
    <div className="space-y-1 px-3 py-2 text-ui-sm text-label-secondary">
      {lines.map(({ key, text }) => <p key={key} className="break-words">{text}</p>)}
      {excluded.length > 0 && (
        <Disclosure title={format(t.cloud.notWrittenBackCount, { count: excluded.length })}>
          <ul className="space-y-1 text-ui-sm text-label-secondary">
            {excluded.map((item) => (
              <li key={item.name}>
                <div title={item.name} className="truncate font-code text-mono">{item.name}</div>
                {item.reason === 'nameConflict' && <div>{t.cloud.excludedNameConflict}</div>}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}

/** The write-backs of a reply of a cloud task, each as the changed-files card a local reply has. */
export default function CloudWriteBacks({ conversationId, turns }: { conversationId: string; turns: readonly CloudWriteBackTurn[] }) {
  const { t } = useI18n();
  return turns.map((turn, index) => (
    <ChangedFilesCard key={turn.loopId ?? `notes:${index}`} conversationId={conversationId} loopId={turn.loopId} notes={notesOf(t, turn)} />
  ));
}
