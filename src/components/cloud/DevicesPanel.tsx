import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { format, useI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import { Button, IconButton } from '@/components/ds/button';
import { useConfirm } from '@/components/ds/confirm-context';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import type { PairedServer } from '@/core/cloud/client';
import { lastReadings, rememberReadings } from './cloudSettingsReadings';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ds/table';
import { Tag } from '@/components/ds/tag';
import { TextField } from '@/components/ds/text-field';
import { focusIsOnWindow } from '@/components/toolbox/cardFocus';
import type { CloudConnection, DeviceItem } from '@/core/cloud/connection';
import { formatRelativeTime } from '@/utils/messageTime';

type CloudText = TranslationDict['cloud'];

function typeLabel(text: CloudText, type: DeviceItem['type']): string {
  if (type === 'mobile') return text.deviceTypeMobile;
  if (type === 'web') return text.deviceTypeWeb;
  return text.deviceTypeDesktop;
}

function RenameForm({ device, disabled, onDone, save }: {
  device: DeviceItem; disabled: boolean; onDone: () => void; save: (name: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(device.name);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (busy || disabled || trimmed === '') return;
    setBusy(true);
    try {
      await save(trimmed);
    } finally {
      setBusy(false);
    }
    onDone();
  };
  return (
    <form className="flex items-center gap-2" onSubmit={(event) => void submit(event)}>
      <TextField
        aria-label={t.cloud.renameLabel}
        disabled={disabled}
        value={name}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onDone(); } }}
        autoFocus
        className="h-7"
      />
      <Button size="sm" variant="secondary" type="submit" busy={busy} disabled={disabled}>{t.common.save}</Button>
      <Button size="sm" variant="plain" onClick={onDone}>{t.common.cancel}</Button>
    </form>
  );
}

/** 「设置 → 云端 → 设备」 (PRD S16): the paired computers and phones, rename, 「移除」, 「移除其他全部设备」. */
export default function DevicesPanel({ connection, thisDeviceId, revision, server, connected = true }: {
  connection: CloudConnection; thisDeviceId: string; revision: number; server?: PairedServer; connected?: boolean;
}) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const [devices, setDevices] = useState<DeviceItem[] | null>(() =>
    !connected && server ? lastReadings(server)?.devices ?? null : null);
  const [failure, setFailure] = useState<'failed' | 'retrying' | null>(null);
  const readOnly = !connected || failure !== null;
  const reading = useRef<Promise<DeviceItem[]> | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  const reload = useCallback(async () => {
    const mine = connection.listDevices();
    reading.current = mine;
    setFailure(previous => previous && 'retrying');
    const [result] = await Promise.allSettled([mine]);
    if (mine !== reading.current) return;
    if (result.status === 'rejected') {
      console.error('[cloud] reading the devices failed:', result.reason);
      setFailure('failed');
      return;
    }
    if (server) rememberReadings(server, { devices: result.value });
    setFailure(null);
    setDevices(result.value);
  }, [connection, server]);

  useEffect(() => {
    if (connected) void reload();
    return () => { reading.current = null; };
  }, [reload, revision, connected]);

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
      await connection.removeDevice(device.deviceId);
    } finally {
      setRemoving(null);
    }
    if (self) return;
    await reload();
    focusAfterRemoval(index);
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
      await connection.removeOtherDevices();
    } finally {
      setRemoving(null);
    }
    await reload();
    focusAfterRemoval(0);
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
                    {renaming === device.deviceId ? (
                      <RenameForm
                        device={device}
                        disabled={readOnly}
                        onDone={() => setRenaming(null)}
                        save={async (name) => {
                          await connection.renameDevice(device.deviceId, name);
                          await reload();
                        }}
                      />
                    ) : (
                      <div className="flex items-center gap-2" data-cloud-device-row={device.deviceId}>
                        <span className="min-w-0 max-w-56 truncate" title={device.name}>{device.name}</span>
                        {device.deviceId === thisDeviceId && <Tag>{t.cloud.thisComputer}</Tag>}
                        <IconButton size="sm" disabled={readOnly} icon={AppIcons.rename} label={t.cloud.rename} onClick={() => setRenaming(device.deviceId)} />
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
                      disabled={readOnly}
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
        <Button size="sm" variant="secondary" busy={removing === 'others'} disabled={readOnly} onClick={() => void removeOthers()}>
          {t.cloud.removeOthers}
        </Button>
      )}
    </section>
  );
}
