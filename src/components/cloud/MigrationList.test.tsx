// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useState } from 'react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { buildMigrationManifest, type CloudExclusions } from '@/core/cloud/migrationManifest';
import { getLocale, setLanguage } from '@/i18n';
import MigrationList from './MigrationList';

describe('migration list', () => {
  let previous: ReturnType<typeof getLocale>;
  beforeEach(() => { previous = getLocale(); setLanguage('zh-CN'); });
  afterEach(() => { cleanup(); setLanguage(previous); });

  it('lists only the five approved categories and marks each unchecked connector as local', () => {
    const manifest = buildMigrationManifest({
      files: [], providers: [], sitePermissions: {},
      connectors: [{ id: 'local', definition: { name: '连接器示例', transport: 'stdio', command: 'example' }, tools: [] }],
    });
    function Page() {
      const [exclusions, setExclusions] = useState<CloudExclusions>({ providers: [], connectors: [] });
      return (
        <DesignSystemProvider>
          <MigrationList manifest={manifest} exclusions={exclusions} localOnly={[]} busy={false} complete={false} onChange={setExclusions} />
        </DesignSystemProvider>
      );
    }
    render(<Page />);
    expect(screen.getByText('记忆')).toBeInTheDocument();
    expect(screen.getByText('技能和专家')).toBeInTheDocument();
    expect(screen.getByText('模型服务和密钥')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^模型服务/ })).toBeNull();
    expect(screen.getByText('网站权限设置')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^连接器/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: '连接器示例' }));
    expect(screen.getByText('只能在这台电脑上用')).toBeInTheDocument();
    expect(screen.queryByText('聊天软件频道')).toBeNull();
  });

  it('expands only local-only results and exposes the full unchecked name', () => {
    const manifest = buildMigrationManifest({
      files: [], providers: [], sitePermissions: {},
      connectors: [{ id: 'local', definition: { name: '连接器示例', transport: 'stdio', command: 'example' }, tools: [] }],
    });
    const page = (ids: string[]) => <DesignSystemProvider>
      <MigrationList manifest={manifest} exclusions={{ providers: [], connectors: [] }} localOnly={ids}
        busy={false} complete onChange={() => {}} />
    </DesignSystemProvider>;
    const view = render(page([]));
    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    view.rerender(page(['local']));
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByTitle('连接器示例')).toBeVisible();
  });
});
