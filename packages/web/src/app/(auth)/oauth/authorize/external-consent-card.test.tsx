import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExternalConsentCard, type ExternalConsentCardProps } from './external-consent-card';

const NAME = '<img src=x onerror=alert(1)>';
const props = (overrides: Partial<ExternalConsentCardProps> = {}): ExternalConsentCardProps => ({
  clientName: NAME,
  metadataHost: 'claude.ai',
  redirectTarget: 'https://claude.ai',
  resource: 'https://wiki.example.com/api/mcp',
  account: { name: 'Taro', username: 'taro' },
  scopeChoice: { options: ['read', 'read_write'], preselect: 'read_write' },
  scopes: ['pages:read', 'pages:write', 'attachments:write', 'feeds:read', 'feeds:write'],
  error: null,
  isSubmitting: false,
  disabled: false,
  onApprove: vi.fn(),
  onDeny: vi.fn(),
  ...overrides,
});

const radio = (name: string) => screen.getByRole('radio', { name });
const approve = () => fireEvent.click(screen.getByRole('button', { name: '許可する' }));

afterEach(cleanup);

describe('ExternalConsentCard', () => {
  it('shows the external identity, disclosures and an accessible read or read/write choice', () => {
    const onApprove = vi.fn();
    const { container } = render(<ExternalConsentCard {...props({ onApprove })} />);

    for (const text of [
      '外部のアプリ',
      `${NAME} に Crowi への接続を許可しますか?`,
      'claude.ai',
      'https://claude.ai',
      'https://wiki.example.com/api/mcp',
      'Taro (@taro)',
      `許可すると、${NAME} は Crowi の wiki の内容を読んで、claude.ai のサービスへ送ることがあります。`,
      `読み書きを許可すると、${NAME} はあなたのアカウントで Crowi のページを作成・変更し、ファイルを追加し、フィードを作成・編集・削除します。フィードは、ほかのメンバーにも共有できます。`,
      'この接続を自分のアプリから始めたのでなければ、許可しないでください。',
    ]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(container.querySelector('img')).toBeNull();

    expect(screen.getByRole('group', { name: '許可する権限' })).toBeInTheDocument();
    expect(radio('読み書き')).toBeChecked();
    expect(radio('読み書き')).toHaveAccessibleDescription('ページの作成・変更・削除、ファイルの追加、フィードの作成・編集・削除');
    expect(radio('読むだけ')).toHaveAccessibleDescription('ページの検索と閲覧、フィードの閲覧');
    approve();
    expect(onApprove).toHaveBeenLastCalledWith('pages:read pages:write attachments:write feeds:read feeds:write');

    fireEvent.click(radio('読むだけ'));
    expect(onApprove).toHaveBeenCalledTimes(1);
    approve();
    expect(onApprove).toHaveBeenLastCalledWith('pages:read feeds:read');
  });

  it.each([
    [
      ['pages:read', 'pages:write', 'attachments:write'],
      ' Crowi のページを作成・変更し、ファイルを追加します。',
      'ページの作成・変更・削除と、ファイルの追加',
      'ページの検索と閲覧',
    ],
    [
      ['pages:read', 'feeds:read', 'feeds:write'],
      'フィードを作成・編集・削除します。フィードは、ほかのメンバーにも共有できます。',
      'フィードの作成・編集・削除',
      'ページの検索と閲覧、フィードの閲覧',
    ],
  ])('discloses only the writes within %j', (scopes, writes, writeHint, readHint) => {
    render(<ExternalConsentCard {...props({ scopes })} />);
    expect(radio('読み書き')).toHaveAccessibleDescription(writeHint);
    expect(radio('読むだけ')).toHaveAccessibleDescription(readHint);
    expect(screen.getByText(`読み書きを許可すると、${NAME} はあなたのアカウントで${writes}`)).toBeInTheDocument();
  });

  it('shows a local app without a host row or the external badge', () => {
    render(
      <ExternalConsentCard {...props({ clientName: 'MCP client (Claude Code, Codex, etc.)', metadataHost: null, redirectTarget: 'http://localhost:51234' })} />,
    );

    for (const text of [
      '手元のアプリ',
      'MCP client (Claude Code, Codex, etc.) に Crowi への接続を許可しますか?',
      'http://localhost:51234',
      'https://wiki.example.com/api/mcp',
      'Taro (@taro)',
      '許可すると、接続したアプリは Crowi の wiki の内容を読んで、そのアプリが使う AI のサービスへ送ることがあります。',
      'この接続を自分のアプリから始めたのでなければ、許可しないでください。',
    ]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.queryByText('外部のアプリ')).not.toBeInTheDocument();
    expect(screen.queryByText('claude.ai')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: '許可する権限' })).toBeInTheDocument();
  });

  it('starts on the preselected choice', () => {
    render(<ExternalConsentCard {...props({ scopeChoice: { options: ['read', 'read_write'], preselect: 'read' } })} />);
    expect(radio('読むだけ')).toBeChecked();
  });

  it.each([
    ['read', '読むだけ', 'pages:read feeds:read'],
    ['read_write', '書き込み (このアプリは読み取りを求めていません)', 'pages:read pages:write attachments:write feeds:read feeds:write'],
  ] as const)('states a single %s permission without radios', (only, label, scope) => {
    const onApprove = vi.fn();
    render(<ExternalConsentCard {...props({ scopeChoice: { options: [only], preselect: only }, onApprove })} />);

    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.getByText(label)).toBeInTheDocument();
    approve();
    expect(onApprove).toHaveBeenCalledWith(scope);
  });
});
