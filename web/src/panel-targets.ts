import type { ConnectorView } from './ConnectorsPanel';
import type { IconName } from './Icon';
import { isWindows } from './platform';

/** Plugins pages, Settings pages and bot detail tabs as plain data: the shell, the command palette and the lazily loaded panels share it without importing each other. */
export const extensionPages = [
  { id: 'catalog', ko: '플러그인', en: 'Plugins', icon: 'extensions' },
  { id: 'advanced', ko: 'MCP 서버', en: 'MCP servers', icon: 'wrench' },
  { id: 'skills', ko: '스킬', en: 'Skills', icon: 'skills' },
  { id: 'installed', ko: '내 확장', en: 'My extensions', icon: 'plug' },
] as const satisfies readonly { id: ConnectorView | 'skills'; ko: string; en: string; icon: IconName }[];

export const pluginsPages = [
  { id: 'dooray', ko: '두레이', en: 'Dooray', icon: 'inbox' },
  { id: 'github', ko: 'GitHub', en: 'GitHub', icon: 'plug' },
  { id: 'notion', ko: 'Notion', en: 'Notion', icon: 'library' },
  { id: 'google', ko: 'Gmail', en: 'Gmail', icon: 'mail' },
  { id: 'imap', ko: '기타 메일', en: 'Other mail', icon: 'mail' },
  { id: 'cabinet', ko: '서류함', en: 'Cabinet', icon: 'folder' },
  { id: 'templates', ko: '저장한 봇 설정', en: 'Saved bot settings', icon: 'robot' },
  ...extensionPages,
] as const;
export type PluginsPage = typeof pluginsPages[number]['id'];

export type SettingsPage = 'general' | 'setup' | 'credentials' | 'notifications' | 'host' | 'history';
/** Settings pages in nav order; host commands run /bin/sh on macOS only. */
export const settingsPages: { id: SettingsPage; ko: string; en: string; icon: IconName }[] = ([
  { id: 'general', ko: '화면 및 동작', en: 'Appearance & behavior', icon: 'settings-gear' },
  { id: 'setup', ko: '시스템 상태', en: 'System status', icon: 'check-circle' },
  { id: 'credentials', ko: '계정 및 인증', en: 'Accounts & authentication', icon: 'key' },
  { id: 'notifications', ko: '알림', en: 'Notifications', icon: 'bell' },
  { id: 'host', ko: '로컬 파일과 명령', en: 'Local files & commands', icon: 'terminal-rectangle' },
  { id: 'history', ko: '지난 대화 기록', en: 'Past agent sessions', icon: 'history' },
] as const).filter(page => page.id !== 'host' || !isWindows);

export type BotDetailTab = 'overview' | 'computer' | 'routines' | 'memory' | 'references' | 'files' | 'settings' | 'group' | 'approvals';
export type PanelTarget = { surface: 'plugins'; page: PluginsPage } | { surface: 'settings'; page: SettingsPage } | { surface: 'bot'; page: BotDetailTab };

export const botTabs: { id: BotDetailTab; ko: string; en: string; icon: IconName }[] = [
  { id: 'overview', ko: '봇 설정', en: 'Bot settings', icon: 'robot' },
  { id: 'computer', ko: '작업 화면', en: 'Workspace', icon: 'display' },
  { id: 'routines', ko: '자동화', en: 'Automation', icon: 'calendar-clock' },
  { id: 'memory', ko: '기억', en: 'Memory', icon: 'brain' },
  { id: 'references', ko: '참고 자료', en: 'Reference files', icon: 'library' },
  { id: 'files', ko: '파일', en: 'Files', icon: 'folder' },
  { id: 'group', ko: '그룹 대화', en: 'Group chat', icon: 'people' },
  { id: 'approvals', ko: '승인 요청', en: 'Approvals', icon: 'shield' },
  { id: 'settings', ko: '기본 정보', en: 'Profile', icon: 'settings-gear' },
];

/** Every Plugins page, Settings page and bot tab; the command palette indexes this list. */
export const panelTargets: { target: PanelTarget; ko: string; en: string; icon: IconName }[] = [
  ...botTabs.map(({ id, ko, en, icon }) => ({ target: { surface: 'bot' as const, page: id }, ko, en, icon })),
  ...pluginsPages.map(({ id, ko, en, icon }) => ({ target: { surface: 'plugins' as const, page: id }, ko, en, icon })),
  ...settingsPages.map(({ id, ko, en, icon }) => ({ target: { surface: 'settings' as const, page: id }, ko, en, icon })),
];
