import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { Dialog } from '@/components/ds/dialog';
import { Icon } from '@/components/ds/icon';
import { Pressable } from '@/components/ds/pressable';
import { Spinner } from '@/components/ds/spinner';
import { InlineMessage } from '@/components/ds/inline-message';
import { Switch } from '@/components/ds/switch';
import { TextField } from '@/components/ds/text-field';
import { Tooltip } from '@/components/ds/tooltip';
import { AppIcons } from '@/components/ds/icons';
import { useCloudConnection } from '@/hooks/useCloudConnection';
import { OFFICIAL_ZONES, type PairOutcome } from '@/core/cloud/connection';
import { installCommands, pickDownloadMirror, type InstallCommands } from '@/core/cloud/install';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildMigrationManifest, confirmMigration, migrationRequired, readMigrationExclusions, readMigrationSources, type CloudExclusions } from '@/core/cloud/migrationManifest';
import { CloudHostError, isCloudAvailable } from '@/core/cloud/bridge';
import MigrationList from './MigrationList';
import { connectionStatusText } from './connectionStatusText';

/** What stays off the server, and which of those choices the user changed on this opening. */
interface Choices {
  exclusions: CloudExclusions;
  changed: ReadonlySet<string>;
}

const CATEGORIES = ['providers', 'connectors'] as const;
const noChoices = (): Choices => ({ exclusions: { providers: [], connectors: [] }, changed: new Set() });

function choiceKey(category: keyof CloudExclusions, id: string): string {
  return JSON.stringify([category, id]);
}

/** The choices read from this computer, with the ones the user changed kept as he left them. */
function keepChanged(read: CloudExclusions, current: Choices): Choices {
  const merge = (category: keyof CloudExclusions) => [
    ...read[category].filter(id => !current.changed.has(choiceKey(category, id))),
    ...current.exclusions[category].filter(id => current.changed.has(choiceKey(category, id))),
  ];
  return { exclusions: { providers: merge('providers'), connectors: merge('connectors') }, changed: current.changed };
}

/** The user's new choices, remembered as changed. */
function change(current: Choices, next: CloudExclusions): Choices {
  const changed = new Set(current.changed);
  for (const category of CATEGORIES) {
    const before = new Set(current.exclusions[category]);
    const after = new Set(next[category]);
    for (const id of [...before, ...after]) {
      if (before.has(id) !== after.has(id)) changed.add(choiceKey(category, id));
    }
  }
  return { exclusions: next, changed };
}

/** The command that prints a new pairing code on the server. */
const NEW_CODE_COMMAND = 'abu pair';
const officialRouteUnavailable = !OFFICIAL_ZONES.cn && !OFFICIAL_ZONES.global;

function CommandBlock({ label, command }: { label: string; command: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(command);
    setCopied(true);
  };
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="space-y-1">
      <div className="text-ui-sm text-label">{label}</div>
      <div className="flex items-start gap-2">
        <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre rounded-control bg-code px-3 py-2 font-code text-mono text-label">{command}</pre>
        <Button size="sm" variant="secondary" icon={copied ? AppIcons.done : AppIcons.copy} onClick={copy}>
          {copied ? t.cloud.copied : t.cloud.copy}
        </Button>
      </div>
    </div>
  );
}

function Outcome({ outcome }: { outcome: PairOutcome }) {
  const { t } = useI18n();
  const openSystemSettings = useSettingsStore((state) => state.openSystemSettings);
  switch (outcome.kind) {
    case 'failed':
      return <InlineMessage tone="danger">{t.cloud.pairFailed}</InlineMessage>;
    case 'routeUnavailable':
      return officialRouteUnavailable ? null : <InlineMessage tone="warning">{t.cloud.routeUnavailable}</InlineMessage>;
    case 'paired':
      return null;
    case 'expired':
      return (
        <InlineMessage tone="warning">
          <div>{t.cloud.codeExpired}</div>
          <CommandBlock label={t.cloud.codeExpiredHint} command={NEW_CODE_COMMAND} />
        </InlineMessage>
      );
    case 'offline':
      return (
        <InlineMessage tone="danger">
          <div>{t.cloud.serverOffline}</div>
          <div className="mt-1 text-ui-sm text-label">{t.cloud.serverOfflineHint}</div>
        </InlineMessage>
      );
    case 'serverTooOld':
      return (
        <InlineMessage tone="warning">
          <div>{t.cloud.serverTooOld}</div>
          <div className="mt-1 text-ui-sm text-label">{t.cloud.serverTooOldHint}</div>
        </InlineMessage>
      );
    case 'clientTooOld':
      return (
        <InlineMessage
          tone="warning"
          action={<Button size="sm" variant="secondary" onClick={() => openSystemSettings('about')}>{t.cloud.checkForUpdates}</Button>}
        >
          {t.cloud.clientTooOld}
        </InlineMessage>
      );
    case 'invalidCode':
    case 'invalidAddress':
      return null;
  }
}

/**
 * The 「连接服务器」 page (PRD S1): the install command and the server requirements, the route
 * note, 「使用自己的地址」, and the pairing code.
 */
export default function ConnectServerPage({ open, onOpenChange, onFocusUnplaced }: {
  open: boolean; onOpenChange: (open: boolean) => void; onFocusUnplaced?: () => void;
}) {
  const { t } = useI18n();
  const { connection, snapshot } = useCloudConnection();
  const [commands, setCommands] = useState<InstallCommands | 'loading' | 'unavailable'>('loading');
  const [mirrorAttempt, setMirrorAttempt] = useState(0);
  const [useOwnAddress, setUseOwnAddress] = useState(officialRouteUnavailable);
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<PairOutcome | null>(null);
  const [manifest, setManifest] = useState<ReturnType<typeof buildMigrationManifest> | null>(null);
  const [choices, setChoices] = useState<Choices>(noChoices);
  const exclusions = choices.exclusions;
  const [localOnly, setLocalOnly] = useState<string[] | null>(null);
  const [migrationFailed, setMigrationFailed] = useState(false);
  /** Why the list could not be read: this computer's library folder, or anything else. */
  const [readFailure, setReadFailure] = useState<'library' | 'other' | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const pairing = useRef(false);
  const codeId = useId();
  const addressId = useId();
  const codeErrorId = useId();
  const addressErrorId = useId();

  // Each opening starts on a fresh code: a code is used once, and the last opening's result
  // (「已连接服务器」 of a device removed since) says nothing about this one. The address stays.
  const [shownOpen, setShownOpen] = useState(open);
  if (shownOpen !== open) {
    setShownOpen(open);
    if (open) {
      setCode('');
      setCommands('loading');
      setOutcome(null);
      setManifest(null);
      setChoices(noChoices());
      setReadFailure(null);
      setLocalOnly(null);
      setMigrationFailed(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    let current = true;
    void pickDownloadMirror((url, signal) => fetch(url, { signal })).then((mirror) => {
      if (current) setCommands(mirror ? installCommands(mirror) : 'unavailable');
    });
    return () => { current = false; };
  }, [open, mirrorAttempt]);

  const pendingMigration = open && snapshot.status === 'connected' && isCloudAvailable() && migrationRequired(connection);
  useEffect(() => {
    if (!pendingMigration) return;
    let active = true;
    void Promise.all([readMigrationSources(), readMigrationExclusions(connection)]).then(([sources, read]) => {
      if (active) {
        setManifest(buildMigrationManifest(sources));
        setChoices(current => keepChanged(read, current));
        setReadFailure(null);
      }
    }, (failure: unknown) => {
      console.error('[cloud] reading the migration list failed:', failure);
      if (active) setReadFailure(failure instanceof CloudHostError && failure.code === 'libraryFileError' ? 'library' : 'other');
    });
    return () => { active = false; };
  }, [pendingMigration, connection, readAttempt]);

  const changeExclusions = (next: CloudExclusions) => setChoices(current => change(current, next));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pairing.current) return;
    pairing.current = true;
    setBusy(true);
    setOutcome(null);
    try {
      const [reply] = await Promise.allSettled([connection.pair(code, useOwnAddress ? address : null)]);
      const result: PairOutcome = reply.status === 'fulfilled' ? reply.value : { kind: 'failed', reason: String(reply.reason) };
      if (result.kind === 'failed') console.error('[cloud] pairing failed:', result.reason);
      setOutcome(result);
    } finally {
      pairing.current = false;
      setBusy(false);
    }
  };

  // The button that connected leaves with its step. The window keeps the focus then, on its own
  // box: Tab goes on to its first control.
  const body = useRef<HTMLDivElement>(null);
  const pairingStep = useRef(false);
  const listStep = manifest !== null || pendingMigration;
  useEffect(() => {
    const left = pairingStep.current && open && listStep;
    pairingStep.current = open && !listStep;
    // A window that waits for an approval is not on the page.
    if (!left || !body.current) return;
    const box = body.current.closest<HTMLElement>('[role="dialog"]')!;
    if (!box.contains(document.activeElement)) box.focus();
  }, [open, listStep]);

  const paired = outcome?.kind === 'paired';
  const dirty = !paired && (code.trim() !== '' || address.trim() !== '');
  const migrate = async () => {
    if (!manifest || busy) return;
    setBusy(true);
    setMigrationFailed(false);
    try {
      // 「重新上传」 can be pressed while the connection is coming back.
      await connection.whenAttemptEnds();
      setLocalOnly(await confirmMigration(connection, manifest, exclusions));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onFocusUnplaced={onFocusUnplaced}
      // The first control is the requirements mark, whose tooltip opens on keyboard focus.
      initialFocus={content => content.querySelector<HTMLElement>('[role="switch"]:not([disabled])')}
      description={manifest || pendingMigration ? t.cloud.migrationDescription : undefined}
      title={manifest || pendingMigration ? t.cloud.migrationTitle : t.cloud.connectServer}
      size="lg"
      closeButton
      dirty={dirty}
      busy={busy}
      settles={manifest !== null || pendingMigration}
      settleKey={localOnly !== null ? 'migration-complete' : manifest ? 'migration-confirm' : 'pair'}
      contentProps={{ 'data-testid': 'cloud-connect-page' }}
      footer={manifest && localOnly === null ? (
        <Button variant="primary" busy={busy} onClick={() => void migrate().then(undefined, () => setMigrationFailed(true))}>
          {busy ? t.cloud.migrationBusy : migrationFailed ? t.cloud.migrationRetry : t.cloud.migrationConfirm}
        </Button>
      ) : (paired || localOnly !== null) && !pendingMigration ? (
        <Button variant="primary" onClick={() => onOpenChange(false)}>{t.cloud.done}</Button>
      ) : !pendingMigration ? (
        <Button variant="primary" type="submit" form={codeId + '-form'} busy={busy}>
          {busy ? t.cloud.connecting : t.cloud.connect}
        </Button>
      ) : undefined}
    >
      <div ref={body}>
      {(listStep || paired) && snapshot.server && (
        <InlineMessage tone={snapshot.status === 'connected' ? 'success' : snapshot.status === 'connecting' ? 'info' : 'warning'}>
          {snapshot.status === 'connected'
            ? format(t.cloud.connectedTo, { name: snapshot.server.serverName })
            : connectionStatusText(snapshot.status, t.cloud)}
        </InlineMessage>
      )}
      {pendingMigration && !manifest && readFailure === null && <Spinner size="sm" label={t.common.loading} />}
      {migrationFailed && <InlineMessage tone="danger">{t.cloud.migrationFailed}</InlineMessage>}
      {pendingMigration && readFailure !== null && (
        <InlineMessage
          tone="danger"
          action={<Button size="sm" variant="secondary" onClick={() => setReadAttempt(attempt => attempt + 1)}>{t.common.retry}</Button>}
        >
          {readFailure === 'library' ? t.cloud.libraryFileError : t.cloud.migrationReadFailed}
        </InlineMessage>
      )}
      {manifest ? (
        <MigrationList manifest={manifest} exclusions={exclusions} localOnly={localOnly ?? []}
          busy={busy} complete={localOnly !== null} onChange={changeExclusions} />
      ) : pendingMigration ? null : (
      <div className="space-y-6">
        <section aria-labelledby={codeId + '-install'} className="space-y-3">
          <div className="flex items-center gap-1">
            <h3 id={codeId + '-install'} className="text-title text-label">{t.cloud.installTitle}</h3>
            <Tooltip side="bottom" content={<span className="whitespace-pre-line">{t.cloud.requirements}</span>}>
              <Pressable aria-label={t.cloud.showRequirements} className="inline-flex size-6 items-center justify-center rounded-control text-label-secondary hover:bg-fill-hover">
                <Icon icon={AppIcons.help} size="sm" />
              </Pressable>
            </Tooltip>
          </div>
          {commands === 'loading' ? <Spinner size="sm" label={t.cloud.loadingCommands} /> : commands === 'unavailable' ? (
            <InlineMessage tone="warning" action={
              <Button size="sm" variant="secondary" onClick={() => {
                setCommands('loading');
                setMirrorAttempt(attempt => attempt + 1);
              }}>{t.common.retry}</Button>
            }>{t.cloud.commandsUnavailable}</InlineMessage>
          ) : (
            <div className="space-y-3">
              <CommandBlock label={t.cloud.commandUnix} command={commands.unix} />
              <CommandBlock label={t.cloud.commandWindows} command={commands.windows} />
              <CommandBlock label={t.cloud.dockerUsage} command={commands.docker} />
            </div>
          )}
          {!officialRouteUnavailable && <p className="text-ui text-label">{t.cloud.routeNote}</p>}
          {officialRouteUnavailable && !useOwnAddress && <InlineMessage tone="warning">{t.cloud.routeUnavailable}</InlineMessage>}
        </section>

        <form id={codeId + '-form'} onSubmit={(event) => void submit(event)} aria-labelledby={codeId + '-code'} className="space-y-3">
          <h3 id={codeId + '-code'} className="text-title text-label">{t.cloud.codeTitle}</h3>
          <div className="space-y-1">
            <Switch checked={useOwnAddress} onCheckedChange={setUseOwnAddress} label={t.cloud.ownAddress} disabled={busy || paired} />
          </div>
          {useOwnAddress && (
            <div className="space-y-1">
              <label htmlFor={addressId} className="text-ui text-label">{t.cloud.address}</label>
              <TextField
                id={addressId}
                value={address}
                onChange={(event) => setAddress(event.target.value)}
                placeholder={t.cloud.addressPlaceholder}
                invalid={outcome?.kind === 'invalidAddress'}
                aria-describedby={outcome?.kind === 'invalidAddress' ? addressErrorId : undefined}
                disabled={busy || paired}
                spellCheck={false}
                autoComplete="off"
              />
              <p className="text-ui-sm text-label-secondary">{t.cloud.ownAddressWindowsNote}</p>
              {outcome?.kind === 'invalidAddress' && <p id={addressErrorId} className="text-ui-sm text-danger">{t.cloud.addressInvalid}</p>}
            </div>
          )}
          <div className="space-y-1">
            <label htmlFor={codeId} className="text-ui text-label">{t.cloud.code}</label>
            <TextField
              id={codeId}
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder={t.cloud.codePlaceholder}
              invalid={outcome?.kind === 'invalidCode'}
              aria-describedby={outcome?.kind === 'invalidCode' ? codeErrorId : undefined}
              disabled={busy || paired}
              spellCheck={false}
              autoComplete="off"
            />
            {outcome?.kind === 'invalidCode' && <p id={codeErrorId} className="text-ui-sm text-danger">{t.cloud.codeInvalid}</p>}
          </div>
          {outcome && <Outcome outcome={outcome} />}
        </form>
      </div>
      )}
      </div>
    </Dialog>
  );
}
