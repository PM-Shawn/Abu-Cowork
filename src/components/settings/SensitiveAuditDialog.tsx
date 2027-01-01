/**
 * SensitiveAuditDialog — one-shot v0.15 sensitive-memory audit dialog.
 *
 * Triggered lazily: the personal-memory settings panel sets
 * `shouldRunMemoryAudit = true` when the user first opens it, which kicks
 * off the scan here. The dialog only opens when there are actual sensitive
 * hits — zero-hit cases (including fresh installs with no memories) are
 * silently marked done so the user is never bothered unnecessarily.
 *
 * Unfinished items are retried by workspace and filename hash.
 *
 * The dialog is a question asked over the settings window. When the scan ends
 * after the settings window has closed, or the settings window goes away while
 * the question is open, nothing is marked done: the panel asks again the next
 * time it opens.
 */

import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ds/button';
import { Checkbox } from '@/components/ds/checkbox';
import { Dialog } from '@/components/ds/dialog';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { Tag } from '@/components/ds/tag';
import { useI18n, format } from '@/i18n';
import { cn } from '@/lib/utils';
import { scanMemoryFiles } from '@/core/memdir/scan';
import { auditMemories, type SensitivePatternId } from '@/core/memdir/sensitiveScan';
import { failedAuditEntries, retryMemoryAudit, type AuditEntry } from '@/core/memdir/memoryAudit';
import { waitForProjectStartup } from '@/core/memdir/projectAccess';
import type { PendingMemoryAudit } from '@/core/memdir/types';
import { useToastStore } from '@/stores/toastStore';
import { setMemoryPrivate } from '@/core/memdir/write';
import { useSettingsStore } from '@/stores/settingsStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';

function patternLabel(id: SensitivePatternId, t: ReturnType<typeof useI18n>['t']): string {
  switch (id) {
    case 'cn_id_card': return t.memory.auditPatternIdCard;
    case 'bank_card': return t.memory.auditPatternBankCard;
    case 'mobile_phone': return t.memory.auditPatternMobile;
    case 'email_with_password': return t.memory.auditPatternEmailPassword;
    case 'salary_keyword': return t.memory.auditPatternSalary;
  }
}

export default function SensitiveAuditDialog() {
  const { t } = useI18n();
  const hasRun = useSettingsStore((s) => s.hasRunSensitiveAudit_v015);
  const saveAudit = useSettingsStore(s => s.saveMemoryAudit);
  const addToast = useToastStore(s => s.addToast);
  const [deferred, setDeferred] = useState<PendingMemoryAudit[]>([]);
  const shouldRun = useSettingsStore((s) => s.shouldRunMemoryAudit);
  const setShouldRun = useSettingsStore((s) => s.setShouldRunMemoryAudit);
  const recentPaths = useWorkspaceStore((s) => s.recentPaths);
  const rowId = useId();

  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [applying, setApplying] = useState(false);

  // Triggered by the personal-memory settings panel (shouldRun = true).
  // Only opens the dialog when there are actual sensitive hits — zero-hit
  // cases (fresh installs included) are silently marked done.
  useEffect(() => {
    if (!shouldRun || hasRun) return;
    let cancelled = false;

    (async () => {
      setLoading(true);
      try {
        await waitForProjectStartup();
        if (cancelled) return;
        const { pendingMemoryAudit, hasRunSensitiveAudit_v015 } = useSettingsStore.getState();
        if (hasRunSensitiveAudit_v015) return;
        if (pendingMemoryAudit.length) {
          const retry = await retryMemoryAudit(pendingMemoryAudit);
          if (cancelled) return;
          setShouldRun(false);
          saveAudit(retry.pending);
          if (!retry.flagged.length || !useSettingsStore.getState().systemSettingsOpen) return;
          setDeferred(retry.deferred);
          setEntries(retry.flagged);
          setOpen(true);
          return;
        }
        const buckets: Array<{ path: string | null; headers: Awaited<ReturnType<typeof scanMemoryFiles>> }> = [];
        buckets.push({ path: null, headers: await scanMemoryFiles(null) });
        for (const wsPath of recentPaths) {
          try {
            buckets.push({ path: wsPath, headers: await scanMemoryFiles(wsPath, true) });
          } catch {
            // Skip inaccessible workspace
          }
        }

        const flagged: AuditEntry[] = [];
        const seen = new Set<string>();
        for (const { path, headers } of buckets) {
          const audited = await auditMemories(headers);
          for (const result of audited) {
            if (seen.has(result.header.filePath)) continue;
            seen.add(result.header.filePath);
            flagged.push({ result, workspacePath: path, selected: true });
          }
        }

        if (cancelled) return;
        setShouldRun(false);
        if (flagged.length === 0) {
          // No sensitive content found — silently mark done, no dialog needed.
          saveAudit([]);
          return;
        }
        // The question belongs over the settings window (which also keeps a native web
        // view out of its way). With that window gone, the panel asks again next time.
        if (!useSettingsStore.getState().systemSettingsOpen) return;
        setEntries(flagged);
        setOpen(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      // Reset the trigger so a future panel open can re-fire the audit.
      setShouldRun(false);
    };
  }, [shouldRun, hasRun, recentPaths, setShouldRun, saveAudit]);

  // The question follows the settings window: when that window closes, the question is taken
  // back unanswered, whether or not the layer registry knew the two belonged together.
  const settingsOpen = useSettingsStore((s) => s.systemSettingsOpen);
  if (open && !settingsOpen) setOpen(false);
  const shown = open && settingsOpen && !loading && !hasRun;

  // The dialog stays on the page while it fades out; its buttons do nothing by then.
  const handleClose = () => {
    if (!shown || applying) return;
    setOpen(false);
    saveAudit([]);
  };

  const handleMarkAll = async () => {
    if (applying || !shown) return;
    setApplying(true);
    try {
      const targets = entries.filter((e) => e.selected);
      const failed: AuditEntry[] = [];
      for (const target of targets) {
        try {
          await setMemoryPrivate(target.result.header.filename, true, target.workspacePath);
        } catch {
          failed.push(target);
        }
      }
      const answered = entries.filter(entry => !failed.includes(entry));
      saveAudit([...deferred, ...await failedAuditEntries(failed, answered)]);
      if (failed.length) addToast({ type: 'error', title: format(t.memory.auditFailed, { count: failed.length }) });
      setOpen(false);
    } finally {
      setApplying(false);
    }
  };

  const toggleEntry = (filename: string, workspacePath: string | null) => {
    if (!shown) return;
    setEntries((prev) =>
      prev.map((e) =>
        e.result.header.filename === filename && e.workspacePath === workspacePath
          ? { ...e, selected: !e.selected }
          : e,
      ),
    );
  };

  const selectedCount = entries.filter((e) => e.selected).length;
  const isEmpty = entries.length === 0;

  return (
    // Only the two buttons close it: this is a one-shot privacy onboarding, and a stray
    // Escape or press outside would silently skip the audit for good. The layer registry
    // closes it when the settings window under it goes away; that marks nothing done.
    <Dialog
      open={shown}
      onOpenChange={(next) => { if (!next) setOpen(false); }}
      role="alertdialog"
      dismissible={false}
      title={(
        <span className="flex items-center gap-2">
          <Icon icon={AppIcons.shield} className="text-warning" />
          {t.memory.auditTitle}
        </span>
      )}
      description={isEmpty
        ? t.memory.auditEmpty
        : format(t.memory.auditIntro, { count: String(entries.length) })}
      footer={(
        <>
          {!isEmpty && (
            <span className="mr-auto self-center text-ui-sm text-label-tertiary">
              {format(t.memory.bulkSelected, { count: String(selectedCount) })}
            </span>
          )}
          <Button variant="plain" onClick={handleClose} disabled={applying}>
            {isEmpty ? t.common.confirm : t.memory.auditCancel}
          </Button>
          {!isEmpty && (
            <Button
              variant="primary"
              icon={AppIcons.private}
              onClick={handleMarkAll}
              disabled={applying || selectedCount === 0}
            >
              {t.memory.auditMarkAll}
            </Button>
          )}
        </>
      )}
    >
      {!isEmpty && (
        <div className="space-y-2">
          {entries.map((entry) => {
            const h = entry.result.header;
            const key = `${entry.workspacePath ?? 'g'}:${h.filename}`;
            const boxId = `${rowId}-${key}`;
            return (
              // The whole row ticks its box: the row is the box's label.
              <label
                key={key}
                htmlFor={boxId}
                className={cn(
                  'flex items-start gap-3 rounded-control border p-3',
                  entry.selected ? 'border-control-border bg-fill-selected' : 'border-separator',
                )}
              >
                <Checkbox
                  id={boxId}
                  checked={entry.selected}
                  onCheckedChange={() => toggleEntry(h.filename, entry.workspacePath)}
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui text-label">{h.name}</span>
                  <span className="mt-1 block truncate font-code text-ui-sm text-label-tertiary">{h.filename}</span>
                  <span className="mt-2 flex flex-wrap gap-1">
                    {entry.result.matches.map((m) => (
                      <Tag key={m.patternId} tone="warning">{patternLabel(m.patternId, t)}</Tag>
                    ))}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      )}
    </Dialog>
  );
}
