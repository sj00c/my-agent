import type { ConnectorView } from './ConnectorsPanel';
import type { IconName } from './Icon';
import { isWindows } from './platform';

/** Plugins pages, Settings pages and bot detail tabs as plain data: the shell, the command palette and the lazily loaded panels share it without importing each other. */
export type PluginsPage = ConnectorView | 'google' | 'imap' | 'dooray' | 'templates' | 'cabinet';
export const pluginsPages: { id: PluginsPage; ko: string; en: string; icon: IconName }[] = [
  { id: 'dooray', ko: '두레이', en: 'Dooray', icon: 'inbox' },
  { id: 'cabinet', ko: '서류함', en: 'Cabinet', icon: 'folder' },
  { id: 'google', ko: 'Google', en: 'Google', icon: 'globe' },
  { id: 'imap', ko: 'IMAP 메일', en: 'IMAP mail', icon: 'mail' },
  { id: 'catalog', ko: '앱', en: 'Apps', icon: 'extensions' },
  { id: 'installed', ko: '설치됨', en: 'Installed', icon: 'plug' },
  { id: 'templates', ko: '템플릿', en: 'Templates', icon: 'robot' },
  { id: 'advanced', ko: '고급', en: 'Advanced', icon: 'wrench' },
];


export type SettingsPage = 'general' | 'setup' | 'credentials' | 'notifications' | 'host' | 'history' | 'usage';
/** Settings pages in nav order; host commands run /bin/sh on macOS only. */
export const settingsPages: { id: SettingsPage; ko: string; en: string; icon: IconName }[] = ([
  { id: 'general', ko: '일반', en: 'General', icon: 'settings-gear' },
  { id: 'setup', ko: '준비 상태', en: 'Readiness', icon: 'check-circle' },
  { id: 'credentials', ko: '계정·비밀값', en: 'Accounts & secrets', icon: 'key' },
  { id: 'notifications', ko: '알림', en: 'Notifications', icon: 'bell' },
  { id: 'host', ko: '로컬 파일과 명령', en: 'Local files & commands', icon: 'terminal-rectangle' },
  { id: 'history', ko: '지난 대화 기록', en: 'Past agent sessions', icon: 'history' },
  { id: 'usage', ko: '사용량·업데이트', en: 'Usage & updates', icon: 'chart-bars' },
] as const).filter(page => page.id !== 'host' || !isWindows);

export type BotDetailTab = 'overview' | 'computer' | 'routines' | 'skills' | 'memory' | 'references' | 'files' | 'settings' | 'group' | 'approvals';
export type PanelTarget = { surface: 'plugins'; page: PluginsPage } | { surface: 'settings'; page: SettingsPage } | { surface: 'bot'; page: BotDetailTab };

export const botTabs: { id: BotDetailTab; ko: string; en: string; icon: IconName; hintKo: string; hintEn: string }[] = [
  { id: 'overview', ko: '개요', en: 'Overview', icon: 'robot', hintKo: '', hintEn: '' },
  { id: 'computer', ko: '컴퓨터', en: 'Computer', icon: 'display', hintKo: '이 봇 전용 브라우저 실시간 화면', hintEn: 'Live view of this bot’s browser' },
  { id: 'routines', ko: '루틴', en: 'Routines', icon: 'calendar-clock', hintKo: '일정·이벤트로 실행되는 작업', hintEn: 'Scheduled and event-triggered work' },
  { id: 'skills', ko: '스킬', en: 'Skills', icon: 'skills', hintKo: '/명령으로 쓰는 재사용 지침', hintEn: 'Reusable /command instructions' },
  { id: 'memory', ko: '메모리와 지식', en: 'Memory & knowledge', icon: 'brain', hintKo: '이 봇이 기억하는 사실과 지침', hintEn: 'Facts and instructions this bot keeps' },
  { id: 'references', ko: '참고 자료', en: 'Reference files', icon: 'library', hintKo: '봇이 읽기만 하는 원본 자료', hintEn: 'Read-only source material' },
  { id: 'files', ko: '파일', en: 'Files', icon: 'folder', hintKo: '대화 작업 공간의 파일', hintEn: 'Files in the conversation workspace' },
  { id: 'group', ko: '그룹', en: 'Group', icon: 'people', hintKo: '여러 봇이 함께하는 그룹 대화', hintEn: 'Group conversations with other bots' },
  { id: 'approvals', ko: '승인', en: 'Approvals', icon: 'shield', hintKo: '대기 중인 승인과 이 봇의 정책', hintEn: 'Pending approvals and this bot’s policy' },
  { id: 'settings', ko: '설정', en: 'Settings', icon: 'settings-gear', hintKo: '연결된 폴더·이름·아바타·알림·템플릿 공유', hintEn: 'Connected folders, name, avatar, notifications, sharing' },
];

/** Every Plugins page, Settings page and bot tab; the command palette indexes this list. */
export const panelTargets: { target: PanelTarget; ko: string; en: string; icon: IconName }[] = [
  ...botTabs.filter(tab => tab.id !== 'overview').map(({ id, ko, en, icon }) => ({ target: { surface: 'bot' as const, page: id }, ko, en, icon })),
  ...pluginsPages.map(({ id, ko, en, icon }) => ({ target: { surface: 'plugins' as const, page: id }, ko: `플러그인 · ${ko}`, en: `Plugins · ${en}`, icon })),
  ...settingsPages.map(({ id, ko, en, icon }) => ({ target: { surface: 'settings' as const, page: id }, ko: `설정 · ${ko}`, en: `Settings · ${en}`, icon })),
];
