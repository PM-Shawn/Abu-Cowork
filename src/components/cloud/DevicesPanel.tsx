import { useCallback, useRef, useState, type FormEvent } from 'react';
import { format, useI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import { Button, IconButton } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import type { PairedServer } from '@/core/cloud/client';
import { lastReadings, rememberReadings } from './cloudSettingsReadings';
import { useCloudSettingsList, type ChangeResult } from './useCloudSettingsList';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ds/table';
import { Tag } from '@/components/ds/tag';
import { TextField } from '@/components/ds/text-field';
import { focusIsOnWindow } from '@/components/toolbox/cardFocus';
import type { CloudConnection, DeviceItem } from '@/core/cloud/connection';
import type { DataLine } from '@/core/cloud/dataLine';
import { formatRelativeTime } from '@/utils/messageTime';

type CloudText = TranslationDict['cloud'];

function typeLabel(text: CloudText, type: DeviceItem['type']): string {
  if (type === 'mobile') return text.deviceTypeMobile;
  if (type === 'web') return text.deviceTypeWeb;
  return text.deviceTypeDesktop;
}

function sameDevice(device: DeviceItem, target: DeviceItem) {
  return device.deviceId === target.deviceId && device.pairedAt === target.pairedAt
    && device.name === target.name && device.rollbackAtPairing === target.rollbackAtPairing;
}

function RenameForm({ device, disabled, onDone, save }: {
  device: DeviceItem; disabled: boolean; onDone: () => void; save: (name: string) => Promise<ChangeResult>;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(device.name);
  const [failure, setFailure] = useState<keyof CloudText['renameFailed'] | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (busy || disabled || trimmed === '') return;
    setBusy(true);
    try {
      const result = await save(trimmed);
      if (result === 'submitted' || result === 'refreshFailed') onDone();
      else setFailure(result);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => void submit(event)}>
      <TextField
        aria-label={t.cloud.renameLabel}
        disabled={disabled}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onDone(); } }}
        autoFocus
        className="h-7"
      />
      <Button size="sm" variant="secondary" type="submit" busy={busy} disabled={!busy && (disabled || name.trim() === '')}>{t.common.save}</Button>
      <Button size="sm" variant="plain" onClick={onDone}>{t.common.cancel}</Button>
      {failure && <InlineMessage tone="danger">{t.cloud.renameFailed[failure]}</InlineMessage>}
    </form>
  );
}

/** 「设置 → 云端 → 设备」 (PRD S16): the paired computers and phones, rename, 「移除」, 「移除其他全部设备」. */
export default function DevicesPanel({ connection, thisDeviceId, revision, server, connected = true }: {
  connection: CloudConnection; thisDeviceId: string; revision: number; server: PairedServer; connected?: boolean;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const read = useCallback((line: DataLine) => connection.listDevices(line), [connection]);
  const remember = useCallback((devices: DeviceItem[]) => rememberReadings(server, { devices }), [server]);
  const { items: devices, failure, readOnly, reload, change } = useCloudSettingsList(
    connection, server, revision, connected, () => connected ? null : lastReadings(server)?.devices ?? null, read, remember,
  );
  const [renaming, setRenaming] = useState<Pick<DeviceItem, 'deviceId' | 'pairedAt'> | null>(null);
  const editing = devices?.find(row => row.deviceId === renaming?.deviceId && row.pairedAt === renaming.pairedAt);
  if (renaming && !editing) setRenaming(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  /** After a row leaves, focus the row now at its place, else the last row. */
  const focusAfterRemoval = (index: number) => {
    requestAnimationFrame(() => {
      if (!focusIsOnWindow()) return;
      const buttons = tableRef.current?.querySelectorAll<HTMLButtonElement>('[data-cloud-device-remove]') ?? [];
      const target = buttons[Math.min(index, buttons.length - 1)];
      target?.focus();
    });
  };

  const remove = async (device: DeviceItem, index: number) => {
    if (removing) return;
    const self = device.deviceId === thisDeviceId;
    const yes = await confirm({
      title: t.cloud.removeConfirmTitle,
      message: self ? t.cloud.removeThisComputerMessage : format(t.cloud.removeConfirmMessage, { name: device.name }),
      confirmLabel: t.cloud.remove,
      tone: 'danger',
    });
    if (!yes) return;
    setRemoving(device.deviceId);
    try {
      const result = await change(rows => rows.some(row => sameDevice(row, device)), line => connection.removeDevice(line, device.deviceId), self);
      if (!self && result === 'submitted') {
        focusAfterRemoval(index);
      }
    } finally {
      setRemoving(null);
    }
  };

  const removeOthers = async () => {
    if (removing) return;
    const yes = await confirm({
      title: t.cloud.removeOthersConfirmTitle,
      message: t.cloud.removeOthersConfirmMessage,
      confirmLabel: t.cloud.removeOthers,
      tone: 'danger',
    });
    if (!yes) return;
    setRemoving('others');
    try {
      const unchanged = (rows: DeviceItem[]) => {
        const targets = rows.filter(row => row.deviceId !== thisDeviceId);
        return targets.length === others.length && others.every(device => targets.some(row => sameDevice(row, device)));
      };
      if (await change(unchanged, line => connection.removeOtherDevices(line)) === 'submitted') focusAfterRemoval(0);
    } finally {
      setRemoving(null);
    }
  };

  const now = Date.now();
  const others = devices?.filter((device) => device.deviceId !== thisDeviceId) ?? [];

  return (
    <section aria-labelledby="cloud-devices-title" className="space-y-2" data-testid="cloud-devices">
      <h4 id="cloud-devices-title" className="text-ui font-medium text-label">{t.cloud.devices}</h4>
      {failure === 'failed' || (failure && devices) ? <InlineMessage tone="danger" action={
        <Button size="sm" variant="secondary" busy={failure === 'retrying'} onClick={() => void reload()}>{t.common.retry}</Button>
      }>{devices ? format(t.cloud.staleList, { reason: t.cloud.devicesReadFailed }) : t.cloud.devicesReadFailed}</InlineMessage>
        : !devices && <Spinner bounded size="sm" label={t.common.loading} />}
      {devices && (
        <div ref={tableRef}>
          <Table label={t.cloud.devices}>
            <TableHeader>
              <TableRow>
                <TableHead>{t.cloud.deviceName}</TableHead>
                <TableHead>{t.cloud.deviceType}</TableHead>
                <TableHead>{t.cloud.lastSeen}</TableHead>
                <TableHead>{t.cloud.pairedAt}</TableHead>
                <TableHead align="right">{null}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {devices.map((device, index) => (
                <TableRow key={device.deviceId}>
                  <TableCell>
                    {device === editing ? (
                      <RenameForm
                        device={device}
                        disabled={readOnly}
                        onDone={() => setRenaming(null)}
                        save={name => change(rows => rows.some(row => sameDevice(row, device)), line => connection.renameDevice(line, device.deviceId, name))}
                      />
                    ) : (
                      <div className="flex items-center gap-2" data-cloud-device-row={device.deviceId}>
                        <span className="min-w-0 max-w-56 truncate" title={device.name}>{device.name}</span>
                        {device.deviceId === thisDeviceId && <Tag>{t.cloud.thisComputer}</Tag>}
                        <IconButton size="sm" disabled={readOnly} icon={AppIcons.rename} label={t.cloud.rename}
                          onClick={() => setRenaming({ deviceId: device.deviceId, pairedAt: device.pairedAt })} />
                      </div>
                    )}
                  </TableCell>
                  <TableCell>{typeLabel(t.cloud, device.type)}</TableCell>
                  <TableCell>{device.lastSeenAt === null ? t.cloud.never : formatRelativeTime(device.lastSeenAt, now)}</TableCell>
                  <TableCell>{formatRelativeTime(device.pairedAt, now)}</TableCell>
                  <TableCell align="right">
                    <Button
                      size="sm"
                      variant="secondary"
                      data-cloud-device-remove={device.deviceId}
                      disabled={readOnly && removing !== device.deviceId}
                      busy={removing === device.deviceId}
                      onClick={() => void remove(device, index)}
                    >
                      {t.cloud.remove}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {others.length > 0 && (
        <Button size="sm" variant="secondary" busy={removing === 'others'} disabled={readOnly && removing !== 'others'} onClick={() => void removeOthers()}>
          {t.cloud.removeOthers}
        </Button>
      )}
    </section>
  );
}
