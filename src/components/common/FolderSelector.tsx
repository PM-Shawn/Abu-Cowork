import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { getBaseName } from '@/utils/pathUtils';
import { Button, IconButton } from '@/components/ds/button';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { Menu, MenuItem, MenuLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator } from '@/components/ds/menu';

export interface CloudFolderOption {
  id: string;
  name: string;
}

export interface FolderSelectorProps {
  currentPath: string | null;
  recentPaths: string[];
  onSelect: (path: string) => void;
  onClear?: () => void;
  cloudFolders?: CloudFolderOption[];
  selectedCloudFolder?: CloudFolderOption | null;
  onSelectCloudFolder?: (folder: CloudFolderOption) => void;
  className?: string;
  appearance?: 'chip' | 'context-bar';
}

/** Get the folder name from a full path */
function getFolderName(path: string): string {
  return getBaseName(path);
}

export default function FolderSelector({
  currentPath,
  recentPaths,
  onSelect,
  onClear,
  cloudFolders = [],
  selectedCloudFolder = null,
  onSelectCloudFolder,
  className,
  appearance = 'chip',
}: FolderSelectorProps) {
  const { t } = useI18n();

  const handleOpenDialog = async () => {
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: t.folder.selectWorkspaceFolder,
      });
      if (selected) {
        onSelect(selected as string);
      }
    } catch (err) {
      console.error('Failed to open folder dialog:', err);
    }
  };

  const hasSelection = Boolean(currentPath || selectedCloudFolder);
  const hasMenuChoices = hasSelection || recentPaths.length > 0 || cloudFolders.length > 0;
  const triggerIcon = selectedCloudFolder
    ? AppIcons.cloud
    : currentPath
      ? AppIcons.folderOpen
      : AppIcons.folder;
  const triggerLabel = selectedCloudFolder
    ? selectedCloudFolder.name
    : currentPath
      ? getFolderName(currentPath)
      : t.folder.loadFolder;

  const trigger = (
    <Button
      variant="plain"
      size="sm"
      icon={triggerIcon}
      className={cn(
        'max-w-full',
        appearance === 'chip' && hasSelection ? 'bg-fill-selected' : 'text-label-secondary',
      )}
      // First time use: nothing to list yet, so the folder dialog opens directly.
      onClick={!hasMenuChoices ? () => { void handleOpenDialog(); } : undefined}
    >
      <span className={cn('min-w-0 truncate', appearance === 'context-bar' ? 'max-w-60' : 'max-w-30')}>
        {triggerLabel}
      </span>
      <Icon icon={AppIcons.expand} size="sm" />
    </Button>
  );

  return (
    <div className={cn('flex min-w-0 items-center gap-1', className)}>
      {!hasMenuChoices ? trigger : (
        <Menu trigger={trigger} side="top" align="start">
          {cloudFolders.length > 0 && onSelectCloudFolder && (
            <>
              <MenuLabel>{t.cloud.cloudFolders}</MenuLabel>
              <MenuRadioGroup
                value={selectedCloudFolder?.id ?? ''}
                onValueChange={(id) => {
                  const picked = cloudFolders.find((folder) => folder.id === id);
                  if (picked) onSelectCloudFolder(picked);
                }}
              >
                {cloudFolders.map((folder) => (
                  <MenuRadioItem key={folder.id} value={folder.id}>
                    <span className="flex max-w-64 items-center gap-1.5 truncate">
                      <Icon icon={AppIcons.cloud} size="sm" className="shrink-0 text-label-secondary" />
                      <span className="truncate">{folder.name}</span>
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
              <MenuSeparator />
            </>
          )}
          {recentPaths.length > 0 && (
            <>
              <MenuLabel>{t.folder.recentFolders}</MenuLabel>
              <MenuRadioGroup value={selectedCloudFolder ? '' : (currentPath ?? '')} onValueChange={onSelect}>
                {recentPaths.slice(0, 5).map((path) => (
                  <MenuRadioItem key={path} value={path}>
                    <span className="block max-w-64 truncate">
                      {getFolderName(path)}
                      <span className="ml-2 text-label-tertiary">{path}</span>
                    </span>
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
              <MenuSeparator />
            </>
          )}
          <MenuItem icon={AppIcons.folderOpen} onSelect={() => { void handleOpenDialog(); }}>
            {recentPaths.length > 0 ? t.folder.selectOtherFolder : `${t.folder.selectFolder}...`}
          </MenuItem>
        </Menu>
      )}

      {/* Clear button (only when folder selected) */}
      {hasSelection && onClear && (
        <IconButton size="sm" icon={AppIcons.close} label={t.folder.clearWorkspace} onClick={onClear} />
      )}
    </div>
  );
}
