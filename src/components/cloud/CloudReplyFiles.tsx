import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { FileCard, ImagePreviewCard, isImageFile } from '@/components/chat/FileAttachment';
import { MAX_FILE_CARDS_SHOWN } from '@/components/chat/fileCardLimit';
import { Button } from '@/components/ds/button';
import { Pressable } from '@/components/ds/pressable';
import { CLOUD_WORKSPACE } from '@/core/cloud/attachments';
import { keepCloudResultFile, pickAndSaveResultFiles } from '@/core/cloud/cloudTaskRuntime';
import { cloudConnection } from '@/core/cloud/connection';
import type { CloudReplyFile } from '@/core/cloud/resultFiles';
import { format, getI18n, useI18n } from '@/i18n';
import { useChatStore } from '@/stores/chatStore';
import { usePreviewStore } from '@/stores/previewStore';
import { useToastStore } from '@/stores/toastStore';

/** An image up to this size is shown in the reply; a larger one is a file card that opens it. */
const MAX_SHOWN_IMAGE_BYTES = 10 * 1024 * 1024;

/** Conversation, digest and path of an image → its kept copy, so a row mounted again shows it at once. */
const keptImages = new Map<string, string>();

function tellOffline(): void {
  const { cloud } = getI18n();
  useToastStore.getState().addToast({ type: 'error', title: cloud.serverOffline, message: cloud.serverOfflineHint });
}

/** An image of the reply, read from its kept copy; `fallback` stands for one this computer has no copy of while offline. */
function CloudImage({ conversationId, file, onOpen, onSave, fallback }: {
  conversationId: string;
  file: CloudReplyFile;
  onOpen: () => void;
  onSave: () => void;
  fallback: React.ReactNode;
}) {
  const connected = useSyncExternalStore(cloudConnection.subscribe, () => cloudConnection.getSnapshot().status === 'connected');
  const key = JSON.stringify([conversationId, file.sha256, file.path]);
  const [answer, setAnswer] = useState<{ key: string; path: string | null } | null>(null);
  const path = keptImages.get(key) ?? (answer?.key === key ? answer.path : undefined);

  useEffect(() => {
    if (keptImages.has(key)) return;
    let cancelled = false;
    void keepCloudResultFile(cloudConnection, conversationId, file).then((kept) => {
      if (kept !== null) keptImages.set(key, kept);
      if (!cancelled) setAnswer({ key, path: kept });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` names the file; a new list brings equal objects
  }, [key, connected]);

  if (path === undefined) return <div className="h-30 w-40 rounded-panel bg-fill" />;
  if (path === null) return fallback;
  return <ImagePreviewCard filePath={path} conversationId={conversationId} kept={{ onOpen, onSave }} />;
}

/**
 * The finished files of a reply of a cloud task without a folder of this computer, which the
 * server holds: the first four and the rest behind one button, as a local reply shows its files.
 * Each opens in the preview from a copy kept with the conversation and can be saved to the computer.
 */
export default function CloudReplyFiles({ conversationId, files }: { conversationId: string; files: readonly CloudReplyFile[] }) {
  const { t } = useI18n();
  const openPreview = usePreviewStore((s) => s.openPreview);
  const [allShown, setAllShown] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const openingRef = useRef<string | null>(null);
  const [saving, setSaving] = useState<string | 'all' | null>(null);
  const savingRef = useRef(false);

  const open = async (file: CloudReplyFile) => {
    if (openingRef.current === file.path) return;
    openingRef.current = file.path;
    setOpening(file.path);
    try {
      const kept = await keepCloudResultFile(cloudConnection, conversationId, file);
      // The person went on to another file or conversation while this one was read.
      if (openingRef.current !== file.path || useChatStore.getState().activeConversationId !== conversationId) return;
      if (kept === null) tellOffline();
      else openPreview(kept, { keptCopyOf: `${CLOUD_WORKSPACE}/${file.path}` });
    } finally {
      if (openingRef.current === file.path) {
        openingRef.current = null;
        setOpening(null);
      }
    }
  };

  const save = async (selection: CloudReplyFile | 'all') => {
    if (savingRef.current) return;
    if (cloudConnection.getSnapshot().status !== 'connected') {
      tellOffline();
      return;
    }
    const all = selection === 'all';
    savingRef.current = true;
    setSaving(all ? 'all' : selection.path);
    try {
      const saved = await pickAndSaveResultFiles(cloudConnection, conversationId, all ? files : [selection],
        all ? t.cloud.saveAll : t.cloud.saveToComputer);
      if (saved) useToastStore.getState().addToast({
        type: 'success', title: all ? format(t.cloud.savedResults, { count: saved.length }) : format(t.cloud.savedFileNotice, { name: saved[0] }),
      });
    } finally {
      savingRef.current = false;
      setSaving(null);
    }
  };

  if (files.length === 0) return null;
  const foldable = files.length > MAX_FILE_CARDS_SHOWN;
  const shown = foldable && !allShown ? files.slice(0, MAX_FILE_CARDS_SHOWN) : files;
  return (
    <div data-testid="cloud-reply-files">
      <div className="mt-2 flex flex-wrap gap-2">
        {shown.map((file) => {
          const card = (
            <FileCard key={file.path} filePath={file.path} description={file.description} opening={opening === file.path} onOpen={() => { void open(file); }}>
              <Button size="sm" variant="secondary" busy={saving === file.path} className="whitespace-nowrap" onClick={() => { void save(file); }}>
                {t.cloud.saveToComputer}
              </Button>
            </FileCard>
          );
          return isImageFile(file.path) && file.size <= MAX_SHOWN_IMAGE_BYTES
            ? <CloudImage key={file.path} conversationId={conversationId} file={file} fallback={card}
                onOpen={() => { void open(file); }} onSave={() => { void save(file); }} />
            : card;
        })}
      </div>
      {files.length > 1 && (
        <div className="mt-2 flex items-center gap-3">
          {foldable && (
            <Pressable
              aria-expanded={allShown}
              onClick={() => setAllShown((value) => !value)}
              className="rounded-control text-ui text-label-secondary transition-colors duration-fast hover:text-label"
            >
              {allShown ? t.chat.collapseFiles : format(t.chat.allFilesCount, { count: files.length })}
            </Pressable>
          )}
          <Button size="sm" variant="secondary" busy={saving === 'all'} onClick={() => { void save('all'); }}>
            {t.cloud.saveAll}
          </Button>
        </div>
      )}
    </div>
  );
}
