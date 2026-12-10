import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { Dialog } from '@/components/ds/dialog';
import { InlineMessage } from '@/components/ds/inline-message';
import { Switch } from '@/components/ds/switch';
import { TextField } from '@/components/ds/text-field';
import { AppIcons } from '@/components/ds/icons';
import { useCloudConnection } from '@/hooks/useCloudConnection';
import { OFFICIAL_ZONES, type PairOutcome } from '@/core/cloud/connection';
import { installCommands, pickDownloadMirror, type InstallCommands } from '@/core/cloud/install';
import { useSettingsStore } from '@/stores/settingsStore';
import { buildMigrationManifest, confirmMigration, migrationRequired, readMigrationExclusions, readMigrationSources, type CloudExclusions } from '@/core/cloud/migrationManifest';
import { isCloudAvailable } from '@/core/cloud/bridge';
import MigrationList from './MigrationList';

/** The command that prints a new pairing code on the server. */
const NEW_CODE_COMMAND = 'abu pair';
const officialRouteUnavailable = !OFFICIAL_ZONES.cn && !OFFICIAL_ZONES.global;

function CommandBlock({ label, command }: { label: string; command: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard.writeText(command);
    setCopied(true);
  };
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="space-y-1">
      <div className="text-ui-sm text-label-secondary">{label}</div>
      <div className="flex items-start gap-2">
        <pre className="min-w-0 flex-1 overflow-x-auto whitespace-pre rounded-control bg-code px-3 py-2 font-code text-mono text-label">{command}</pre>
        <Button size="sm" variant="secondary" icon={copied ? AppIcons.done : AppIcons.copy} onClick={copy}>
          {copied ? t.cloud.copied : t.cloud.copy}
        </Button>
      </div>
    </div>
  );
}

function Outcome({ outcome, serverName }: { outcome: PairOutcome; serverName: string }) {
  const { t } = useI18n();
  const openSystemSettings = useSettingsStore((state) => state.openSystemSettings);
  switch (outcome.kind) {
    case 'failed':
      return <InlineMessage tone="danger">{outcome.reason}</InlineMessage>;
    case 'routeUnavailable':
      return officialRouteUnavailable ? null : <InlineMessage tone="warning">{t.cloud.routeUnavailable}</InlineMessage>;
    case 'paired':
      return <InlineMessage tone="success">{format(t.cloud.connectedTo, { name: serverName })}</InlineMessage>;
    case 'expired':
      return (
        <InlineMessage tone="warning">
          <div>{t.cloud.codeExpired}</div>
          <div className="mt-1 text-ui-sm text-label-secondary">{t.cloud.codeExpiredHint}</div>
          <code className="mt-1 inline-block rounded-control bg-code px-2 py-0.5 font-code text-code-inline">{NEW_CODE_COMMAND}</code>
        </InlineMessage>
      );
    case 'offline':
      return (
        <InlineMessage tone="danger">
          <div>{t.cloud.serverOffline}</div>
          <div className="mt-1 text-ui-sm text-label-secondary">{t.cloud.serverOfflineHint}</div>
        </InlineMessage>
      );
    case 'serverTooOld':
      return (
        <InlineMessage tone="warning">
          <div>{t.cloud.serverTooOld}</div>
          <div className="mt-1 text-ui-sm text-label-secondary">{t.cloud.serverTooOldHint}</div>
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
export default function ConnectServerPage({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useI18n();
  const { connection, snapshot } = useCloudConnection();
  const [commands, setCommands] = useState<InstallCommands | null>(null);
  const [useOwnAddress, setUseOwnAddress] = useState(false);
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<PairOutcome | null>(null);
  const [failure, setFailure] = useState('');
  const [manifest, setManifest] = useState<ReturnType<typeof buildMigrationManifest> | null>(null);
  const [exclusions, setExclusions] = useState<CloudExclusions>({ providers: [], connectors: [] });
  const [localOnly, setLocalOnly] = useState<string[] | null>(null);
  const [migrationFailed, setMigrationFailed] = useState(false);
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
      setFailure('');
      setOutcome(null);
      setManifest(null);
      setExclusions({ providers: [], connectors: [] });
      setLocalOnly(null);
      setMigrationFailed(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    let current = true;
    void pickDownloadMirror((url, signal) => fetch(url, { signal })).then((mirror) => {
      if (current) setCommands(mirror ? installCommands(mirror) : null);
    });
    return () => { current = false; };
  }, [open]);

  const pendingMigration = open && snapshot.status === 'connected' && isCloudAvailable() && migrationRequired(connection);
  useEffect(() => {
    if (!pendingMigration) return;
    let active = true;
    void Promise.all([readMigrationSources(), readMigrationExclusions(connection)]).then(([sources, choices]) => {
      if (active) {
        setManifest(buildMigrationManifest(sources));
        setExclusions(choices);
      }
    });
    return () => { active = false; };
  }, [pendingMigration, connection]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pairing.current) return;
    pairing.current = true;
    setBusy(true);
    setOutcome(null);
    setFailure('');
    try {
      const [reply] = await Promise.allSettled([connection.pair(code, useOwnAddress ? address : null)]);
      if (reply.status === 'fulfilled') setOutcome(reply.value);
      else setFailure(reply.reason instanceof Error ? reply.reason.message : String(reply.reason));
    } finally {
      pairing.current = false;
      setBusy(false);
    }
  };

  const paired = outcome?.kind === 'paired';
  const dirty = !paired && (code.trim() !== '' || address.trim() !== '');
  const migrate = async () => {
    if (!manifest || busy) return;
    setBusy(true);
    setMigrationFailed(false);
    try {
      setLocalOnly(await confirmMigration(connection, manifest, exclusions));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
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
          {migrationFailed ? t.cloud.migrationRetry : t.cloud.migrationConfirm}
        </Button>
      ) : (paired || localOnly !== null) && !pendingMigration ? (
        <Button variant="primary" onClick={() => onOpenChange(false)}>{t.cloud.done}</Button>
      ) : !pendingMigration ? (
        <Button variant="primary" type="submit" form={codeId + '-form'} busy={busy}>
          {busy ? t.cloud.connecting : t.cloud.connect}
        </Button>
      ) : undefined}
    >
      {manifest ? (
        <MigrationList manifest={manifest} exclusions={exclusions} localOnly={localOnly ?? []}
          busy={busy} complete={localOnly !== null} onChange={setExclusions} />
      ) : pendingMigration ? null : (
      <div className="space-y-6">
        <section aria-labelledby={codeId + '-install'} className="space-y-3">
          <h3 id={codeId + '-install'} className="text-title text-label">{t.cloud.installTitle}</h3>
          {commands && (
            <div className="space-y-3">
              <CommandBlock label={t.cloud.commandUnix} command={commands.unix} />
              <CommandBlock label={t.cloud.commandWindows} command={commands.windows} />
              <CommandBlock label={t.cloud.dockerUsage} command={commands.docker} />
            </div>
          )}
          <p className="text-ui-sm text-label-secondary">{t.cloud.requirements}</p>
          <p className="text-ui text-label">
            <span>{t.cloud.routeNote}</span>
            {officialRouteUnavailable && <span className="block">{t.cloud.routeUnavailable}</span>}
          </p>
        </section>

        <form id={codeId + '-form'} onSubmit={(event) => void submit(event)} aria-labelledby={codeId + '-code'} className="space-y-3">
          <h3 id={codeId + '-code'} className="text-title text-label">{t.cloud.codeTitle}</h3>
          <div className="space-y-1">
            <Switch checked={useOwnAddress} onCheckedChange={setUseOwnAddress} label={t.cloud.ownAddress} disabled={busy || paired} />
            <p className="text-ui-sm text-label-secondary">{t.cloud.ownAddressWindowsNote}</p>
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
                disabled={paired}
                spellCheck={false}
                autoComplete="off"
              />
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
              disabled={paired}
              spellCheck={false}
              autoComplete="off"
            />
            {outcome?.kind === 'invalidCode' && <p id={codeErrorId} className="text-ui-sm text-danger">{t.cloud.codeInvalid}</p>}
          </div>
          {outcome && <Outcome outcome={outcome} serverName={snapshot.server?.serverName ?? ''} />}
          {failure && <InlineMessage tone="danger">{failure}</InlineMessage>}
        </form>
      </div>
      )}
    </Dialog>
  );
}
