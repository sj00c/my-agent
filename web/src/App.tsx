import { openActivity } from './activity';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, DragEvent, FormEvent, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { Health, Provider, Session, SessionDetail, SessionStatus, WorkspaceFile } from '../../shared/types';
import type { DesktopState } from '../../shared/desktop';
import type { Skill } from '../../shared/automation';
import type { ThreadBranch } from '../../shared/threads';
import NewSessionDialog from './NewSessionDialog';
import SetupDialog from './SetupDialog';
import { SetupNotice } from './SetupNotice';
import InlineTool, { ToolGroup, hiddenTool } from './InlineTool';
import ModelPicker from './ModelPicker';
import { MyBotIcon } from './Icons';
import { api, errorMessage, useSession } from './use-session';

import type { BotSection, ProductBot } from '../../shared/product';
import ArtifactPanel from './ArtifactPanel';
import VoicePanel, { VoiceAutoReader } from './VoicePanel';
import { BotRoster, rosterOrder } from './BotRoster';
import { BotAvatar } from './BotAvatar';
import { BotPresence, type PresenceMood } from './BotPresence';
import { UpdateIndicator } from './UpdateIndicator';
import { CommandPalette } from './FeatureShell';
import BotDetailPane, { type BotDetailTab, type PanelTarget } from './BotDetailPane';
import PluginsDialog, { usePluginCount, type PluginsPage } from './PluginsDialog';
import SettingsDialog, { settingsPages, type SettingsPage } from './SettingsDialog';
import { AttachmentChips, ComposerPickers, FailedSendCards, ErrorActions, FormatToolbar, InlineApprovals, MessageActions, QueueStatus, ReferenceChips, useConversationFeatures, type AttachmentRef, type ComposerPicker, type FailedSend } from './ConversationFeatures';
import { ConnectorChatCards } from './ConnectorsPanel';
import { applyFormat, continueList, shortcutFormat, type FormatKind, type TextEdit } from './composer-format';
import { useReactionPrefs } from './EmojiReactions';
import MessageAttachments from './MessageAttachments';
import { messagePreviewText, splitAttachments, withAttachments } from '../../shared/attachments';
import MessageMarkdown from './MessageMarkdown';
import { ThreadPane, type ThreadTarget } from './ThreadPane';
import IssueDialog, { useIssueReports } from './IssueDialog';
import { Onboarding, onboardingPending } from './Onboarding';
import { TemplateImportConfirm } from './TemplateGallery';
import { NativeAppsIndicator } from './NativeAppsPanel';
import { WebAuthnConsent } from './WebAuthnConsent';
import { Icon, type IconName } from './Icon';
import { useShellPreferences, type Locale, type Translate } from './shell-locale';
import './feature-shell.css';

const selectionKey = 'agent-desk:selected-session';
const failedSendsKey = 'my-bot:failed-sends';
const attachmentsKey = 'my-bot:attachments';
const maxPromptLength = 32000;
const maxUploadBytes = 20 * 1024 * 1024;
const desktopBridge = window.agentDeskDesktop;

interface Outgoing { text: string; attachments: string[]; replyTo?: { eventId: number; text: string }; recipient?: string; mode: 'queue' | 'interrupt' }
function readStored<T>(key: string, valid: (value: unknown) => value is T): T[] {
  try { const saved: unknown = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(saved) ? saved.filter(valid) : []; } catch { return []; }
}
function isFailedSend(value: unknown): value is FailedSend {
  return Boolean(value && typeof value === 'object' && 'id' in value && 'sessionId' in value && 'text' in value && 'attachments' in value && typeof value.id === 'string' && typeof value.sessionId === 'string' && typeof value.text === 'string' && Array.isArray(value.attachments));
}
function isStoredAttachment(value: unknown): value is AttachmentRef & { sessionId: string } {
  return Boolean(value && typeof value === 'object' && 'id' in value && 'sessionId' in value && 'name' in value && 'status' in value && value.status === 'attached' && typeof value.name === 'string' && typeof value.sessionId === 'string');
}
/** Never overwrite: pick `name (2).ext`, `name (3).ext`, … against existing and in-flight names. */
function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const [base, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let index = 2; ; index += 1) { const candidate = `${base} (${index})${extension}`; if (!taken.has(candidate)) return candidate; }
}
function attachmentName(file: File): string {
  const cleaned = file.name.replace(/[/\\\x00-\x1f\x7f]/g, '_').slice(-200);
  if (cleaned && cleaned !== 'image.png') return cleaned;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const extension = file.type.startsWith('image/') ? `.${file.type.slice(6).replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '') || 'png'}` : '';
  return `pasted-${stamp}${extension}`;
}

/** Grok Bot shell geometry: 280px sidebar (240–400 resizable), 88px compact rail, main area never below 424px. */
const sidebar = { default: 280, min: 240, max: 400, compact: 88, mainMin: 424, collapseBelow: 210, expandAbove: 220, widthKey: 'sand.sidebar.width', collapsedKey: 'sand.sidebar.collapsed' } as const;
const detail = { default: 340, min: 280, max: 560, widthKey: 'my-bot:detail.width' } as const;
const mobileWidth = 640;
const formatBarKey = 'my-bot:format-toolbar';
function storedNumber(key: string, fallback: number, min: number, max: number): number {
  try { const value = Number(localStorage.getItem(key)); return Number.isFinite(value) && value >= min && value <= max ? value : fallback; } catch { return fallback; }
}
/** Centered transcript separator: 오늘/어제 + time, otherwise date + time. */
function dayLabel(at: number, locale: Locale, t: Translate): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return `${t('오늘', 'Today')} ${time}`;
  if (date.toDateString() === yesterday.toDateString()) return `${t('어제', 'Yesterday')} ${time}`;
  return `${date.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) })} ${time}`;
}

/** Who started a turn the user didn't type (external deliveries arrive with source 'mail', incl. Dooray). */
function sourceLabel(source: string, t: Translate): string {
  const labels: Record<string, [string, string]> = { mail: ['외부에서 전달됨 (메일·두레이)', 'Delivered from outside (mail/Dooray)'], routine: ['루틴 실행', 'Routine run'], handoff: ['다른 봇이 전달', 'Handed off by a bot'], group: ['그룹 대화', 'Group chat'] };
  const label = labels[source];
  return label ? t(...label) : t('자동 실행', 'Automatic');
}

export default function App() {
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const requested = new URLSearchParams(window.location.search).get('session');
    if (requested) return requested;
    try { return localStorage.getItem(selectionKey); } catch { return null; }
  });
  const [sessions, setSessions] = useState<ProductBot[]>([]);
  const [sections, setSections] = useState<BotSection[]>([]);
  const { t, locale, spellCheck, preferencesError } = useShellPreferences();
  const statusLabels: Record<SessionStatus, string> = { idle: t('대기 중', 'Idle'), running: t('실행 중', 'Running'), completed: t('완료', 'Completed'), failed: t('실패', 'Failed'), cancelled: t('중단됨', 'Stopped') };
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [plugins, setPlugins] = useState<{ page?: PluginsPage } | null>(null);
  const [settings, setSettings] = useState<{ page?: SettingsPage } | null>(null);
  const [detailTab, setDetailTab] = useState<BotDetailTab | null>(null);
  const [accountMenu, setAccountMenu] = useState(false);
  const [plusMenu, setPlusMenu] = useState(false);
  const [picker, setPicker] = useState<ComposerPicker | null>(null);
  const [formatBar, setFormatBar] = useState(() => { try { return localStorage.getItem(formatBarKey) === 'true'; } catch { return false; } });
  const [sidebarWidth, setSidebarWidth] = useState(() => storedNumber(sidebar.widthKey, sidebar.default, sidebar.min, sidebar.max));
  const [collapsed, setCollapsed] = useState(() => { try { return localStorage.getItem(sidebar.collapsedKey) === 'true'; } catch { return false; } });
  const [sidebarAnimating, setSidebarAnimating] = useState(false);
  const [detailWidth, setDetailWidth] = useState(() => storedNumber(detail.widthKey, detail.default, detail.min, detail.max));
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const pluginCount = usePluginCount();
  const toggleSidebarRef = useRef<() => void>(() => {});
  const jumpToBotRef = useRef<(slot: number) => void>(() => {});
  const mobile = windowWidth <= mobileWidth;
  // Compact rail: chosen by the user, or forced while the window cannot fit the expanded sidebar plus a 424px main area.
  const compact = !mobile && (collapsed || windowWidth < sidebarWidth + sidebar.mainMin);
  const sidebarColumn = mobile ? 0 : compact ? sidebar.compact : sidebarWidth;
  const detailOverlay = Boolean(detailTab) && windowWidth - sidebarColumn - detailWidth < sidebar.mainMin;
  useEffect(() => {
    const resize = () => setWindowWidth(window.innerWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useEffect(() => { try { localStorage.setItem(sidebar.widthKey, String(sidebarWidth)); localStorage.setItem(sidebar.collapsedKey, String(collapsed)); localStorage.setItem(detail.widthKey, String(detailWidth)); localStorage.setItem(formatBarKey, String(formatBar)); } catch { /* Layout preferences stay in memory when storage is unavailable. */ } }, [sidebarWidth, collapsed, detailWidth, formatBar]);
  useEffect(() => {
    if (!accountMenu && !plusMenu) return;
    const close = (event: Event) => {
      if (event instanceof globalThis.KeyboardEvent ? event.key !== 'Escape' : event.target instanceof Element && event.target.closest('.account-anchor, .composer-plus-anchor')) return;
      setAccountMenu(false); setPlusMenu(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', close); };
  }, [accountMenu, plusMenu]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [artifact, setArtifactState] = useState<{ sessionId: string; path: string } | null>(null);
  const artifactRef = useRef(artifact);
  const artifactGuard = useRef<(() => boolean) | null>(null);
  const closeArtifact = useCallback(() => { artifactRef.current = null; setArtifactState(null); }, []);
  // Replacing an open artifact asks first, so unsaved drafts are never silently discarded.
  const setArtifact = useCallback((next: { sessionId: string; path: string }) => {
    const current = artifactRef.current;
    if (current?.sessionId === next.sessionId && current.path === next.path) return;
    if (current && artifactGuard.current && !artifactGuard.current()) return;
    artifactRef.current = next; setArtifactState(next);
  }, []);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [reply, setReply] = useState<{ eventId: number; text: string } | null>(null);
  const [recipient, setRecipient] = useState<string | null>(null);
  const [sendMode, setSendMode] = useState<'queue' | 'interrupt'>('queue');
  const [queueRevision, setQueueRevision] = useState(0);
  const [jumpEvent, setJumpEvent] = useState<number | undefined>();
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState('');
  const [health, setHealth] = useState<Health | null>(null);
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState('');
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  /** The account the sign-in dialog was opened for, so it starts on that row. */
  const [setupProvider, setSetupProvider] = useState<Provider | null>(null);
  /** Incremented to open the setup notice card (composer blocker, desktop notification click). */
  const [setupSignal, setSetupSignal] = useState(0);
  const openAccounts = useCallback((provider?: Provider) => { setSetupProvider(provider ?? null); setSetupOpen(true); }, []);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [desktopState, setDesktopState] = useState<DesktopState | null>(null);
  const [desktopBusy, setDesktopBusy] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    try { const saved: unknown = JSON.parse(localStorage.getItem('my-bot:drafts') || '{}'); return saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {}; } catch { return {}; }
  });
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [changingModel, setChangingModel] = useState(false);
  const [operationError, setOperationError] = useState('');
  const [uploadNotice, setUploadNotice] = useState('');
  const [attachments, setAttachments] = useState<Record<string, AttachmentRef[]>>(() => {
    const grouped: Record<string, AttachmentRef[]> = {};
    for (const { sessionId, ...item } of readStored(attachmentsKey, isStoredAttachment)) (grouped[sessionId] ??= []).push(item);
    return grouped;
  });
  const [failedSends, setFailedSends] = useState<FailedSend[]>(() => readStored(failedSendsKey, isFailedSend));
  const [resending, setResending] = useState('');
  const [threads, setThreads] = useState<ThreadBranch[]>([]);
  const [threadTarget, setThreadTarget] = useState<ThreadTarget | null>(null);
  const [issueTarget, setIssueTarget] = useState<{ sessionId: string; eventId: number } | null>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [featureRevision, setFeatureRevision] = useState(0);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const reactionPrefs = useReactionPrefs();
  const pendingFiles = useRef(new Map<string, { sessionId: string; file: File; name: string }>());
  const uploadQueue = useRef<string[]>([]);
  const onboardingChecked = useRef(false);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const listController = useRef<AbortController | null>(null);
  const healthController = useRef<AbortController | null>(null);
  const operations = useRef(new Set<AbortController>());
  const refreshTimer = useRef<number | undefined>(undefined);
  const submitLock = useRef(false);
  const uploadLock = useRef(false);
  const stopLock = useRef(false);
  const modelLock = useRef(false);
  const textArea = useRef<HTMLTextAreaElement>(null);
  // True while the user wants to keep typing: cleared only when focus moves to another focusable control.
  // Disabling a focused textarea (session reload) drops focus to <body>, possibly without any blur event.
  const composerFocusWanted = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const chatScroll = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const draftKey = selectedId || 'new';
  const draft = drafts[draftKey] || '';
  const sessionAttachments = attachments[draftKey] ?? [];
  const attachedNames = sessionAttachments.filter(item => item.status === 'attached').map(item => item.name);
  const attachmentsBusy = sessionAttachments.some(item => item.status === 'pending');

  const refreshSessions = useCallback(async () => {
    listController.current?.abort();
    const controller = new AbortController();
    listController.current = controller;
    try {
      const [result, threadList] = await Promise.all([
        api<{ bots: ProductBot[]; sections: BotSection[] }>('/api/product/bots', { signal: controller.signal }),
        api<{ threads: ThreadBranch[] }>('/api/threads', { signal: controller.signal }),
      ]);
      if (controller.signal.aborted) return;
      const branches = new Set(threadList.threads.map(thread => thread.branchSessionId));
      setThreads(threadList.threads);
      setSessions(result.bots.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      setSections(result.sections);
      setSessionsError('');
      setSelectedId(current => current && result.bots.some(session => session.id === current) ? current : result.bots.find(session => !branches.has(session.id))?.id ?? null);
    } catch (cause) {
      if (!controller.signal.aborted) setSessionsError(errorMessage(cause));
    } finally {
      if (!controller.signal.aborted) setSessionsLoading(false);
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    healthController.current?.abort();
    const controller = new AbortController();
    healthController.current = controller;
    setHealthLoading(true);
    try {
      const result = await api<Health>('/api/health', { signal: controller.signal });
      if (!controller.signal.aborted) { setHealth(result); setHealthError(''); }
    } catch (cause) {
      if (!controller.signal.aborted) setHealthError(errorMessage(cause));
    } finally {
      if (!controller.signal.aborted) setHealthLoading(false);
    }
  }, []);

  const onSessionActivity = useCallback(() => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => { void refreshSessions(); }, 300);
  }, [refreshSessions]);
  const { state, loading, error: sessionError, connection, acceptTurn, reload } = useSession(selectedId, onSessionActivity);
  const conversationFeatures = useConversationFeatures(selectedId, state.messages.length);
  const issueReports = useIssueReports(selectedId, featureRevision);
  useEffect(() => { try { localStorage.setItem('my-bot:drafts', JSON.stringify(drafts)); } catch { /* Keep in-memory drafts if storage is unavailable. */ } }, [drafts]);
  useEffect(() => { try { localStorage.setItem(failedSendsKey, JSON.stringify(failedSends)); } catch { /* Keep in-memory failed sends if storage is unavailable. */ } }, [failedSends]);
  useEffect(() => {
    // Only completed uploads survive reloads; in-flight File objects cannot be restored.
    const stored = Object.entries(attachments).flatMap(([sessionId, items]) => items.filter(item => item.status === 'attached').map(item => ({ ...item, sessionId })));
    try { localStorage.setItem(attachmentsKey, JSON.stringify(stored)); } catch { /* Keep in-memory attachments if storage is unavailable. */ }
  }, [attachments]);
  // The guide waits for a usable PC (Docker, bot images, one signed-in account): before that the setup notice leads.
  const setupDone = Boolean(health?.docker.available && health.docker.imageReady && health.providers.some(provider => provider.configured));
  useEffect(() => {
    if (sessionsLoading || !setupDone || onboardingChecked.current) return;
    onboardingChecked.current = true;
    if (onboardingPending()) setOnboardingOpen(true);
  }, [sessionsLoading, setupDone]);
  useEffect(() => {
    // Local send/attachment state of deleted conversations has nothing left to refer to.
    if (sessionsLoading || sessionsError) return;
    const live = new Set(sessions.map(item => item.id));
    setFailedSends(current => current.every(item => live.has(item.sessionId)) ? current : current.filter(item => live.has(item.sessionId)));
    setAttachments(current => Object.keys(current).every(id => live.has(id)) ? current : Object.fromEntries(Object.entries(current).filter(([id]) => live.has(id))));
  }, [sessions, sessionsLoading, sessionsError]);
  useEffect(() => {
    // A file dropped outside the conversation must not navigate the window away from the app.
    const guard = (event: globalThis.DragEvent) => { if (event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault(); };
    window.addEventListener('dragover', guard);
    window.addEventListener('drop', guard);
    return () => { window.removeEventListener('dragover', guard); window.removeEventListener('drop', guard); };
  }, []);
  useEffect(() => {
    const stream = openActivity();
    stream.onopen = onSessionActivity;
    stream.onmessage = message => {
      try {
        const data: unknown = JSON.parse(message.data);
        if (data && typeof data === 'object' && 'event' in data && data.event && typeof data.event === 'object' && 'type' in data.event && ['user', 'status', 'done', 'error', 'queue', 'approval'].includes(String(data.event.type))) onSessionActivity();
      } catch (cause) { setOperationError(errorMessage(cause)); }
    };
    stream.addEventListener('feature', () => { onSessionActivity(); setFeatureRevision(value => value + 1); });
    return () => stream.close();
  }, [onSessionActivity]);
  useEffect(() => {
    if (!selectedId || !state.cursor) return;
    const controller = new AbortController();
    const markRead = () => {
      if (document.visibilityState !== 'visible') return;
      void api(`/api/product/bots/${encodeURIComponent(selectedId)}/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventId: state.cursor }), signal: controller.signal }).catch(cause => { if (!controller.signal.aborted) setOperationError(errorMessage(cause)); });
      void desktopBridge?.markRead(selectedId).catch(cause => setOperationError(errorMessage(cause)));
    };
    const timer = window.setTimeout(markRead, 500);
    document.addEventListener('visibilitychange', markRead);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', markRead); };
  }, [selectedId, state.cursor]);
  useEffect(() => {
    const command = (value: string) => {
      if (value === 'new-session') setNewTaskOpen(true);
      if (value === 'preferences') setSettings({ page: 'general' });
      if (value === 'search') setPaletteOpen(true);
      if (value === 'setup') setSetupSignal(signal => signal + 1);
      if (value === 'quick-chat') {
        setPlugins(null); setSettings(null); setPaletteOpen(false); setSetupOpen(false); setNewTaskOpen(false);
        window.requestAnimationFrame(() => textArea.current?.focus());
      }
    };
    const stop = desktopBridge?.onCommand?.(command);
    const keydown = (event: globalThis.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setPaletteOpen(value => !value); }
      if ((event.metaKey || event.ctrlKey) && event.key === ',') { event.preventDefault(); setSettings({ page: 'general' }); }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b' && !event.defaultPrevented) { event.preventDefault(); toggleSidebarRef.current(); }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'n') { event.preventDefault(); setNewTaskOpen(true); }
      // ⌘1…⌘9 / Ctrl+1…9: the Nth bot of the roster (9 = the last), like browser tabs. `code` keeps it layout-independent.
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && /^Digit[1-9]$/.test(event.code) && !event.defaultPrevented) { event.preventDefault(); jumpToBotRef.current(Number(event.code.slice(5))); }
    };
    window.addEventListener('keydown', keydown);
    return () => { stop?.(); window.removeEventListener('keydown', keydown); };
  }, []);
  useEffect(() => {
    if (jumpEvent === undefined || loading) return;
    const target = state.messages.findLast(message => message.order <= jumpEvent);
    const element = document.getElementById(`message-${target?.order ?? jumpEvent}`);
    if (element) { stickToBottom.current = false; element.scrollIntoView({ block: 'center' }); element.focus(); setJumpEvent(undefined); }
  }, [jumpEvent, loading, state.messages]);
  const session = state.session;
  const summary = sessions.find(item => item.id === selectedId);
  const running = session?.status === 'running';
  const readiness = health?.providers.find(item => item.id === session?.provider);
  const environmentReady = Boolean(health?.docker.available && health.docker.imageReady);
  const authMissing = Boolean(session && readiness && !readiness.configured);
  // The setup notice walks the PC setup and the first sign-in; this covers a ready PC whose selected bot uses the other, signed-out account.
  const botLogin = !healthError && health && environmentReady && authMissing && session ? session.provider : null;
  const sendBlocker = healthError ? `${t('서버 상태 확인 실패', 'Server status unavailable')}: ${healthError}` : !health ? t('실행 환경 확인 중입니다.', 'Checking environment.') : !health.docker.available || !health.docker.imageReady ? health.docker.detail : session && !readiness?.configured ? readiness?.detail || t('선택한 에이전트의 인증이 필요합니다.', 'Authenticate the selected agent.') : '';

  useEffect(() => {
    void refreshSessions();
    void refreshHealth();
    return () => {
      listController.current?.abort();
      healthController.current?.abort();
      window.clearTimeout(refreshTimer.current);
    };
  }, [refreshSessions, refreshHealth]);

  useEffect(() => {
    if (!desktopBridge) return;
    let active = true;
    let receivedState = false;
    const stopState = desktopBridge.onState(value => {
      receivedState = true;
      setDesktopState(value);
    });
    const stopOpen = desktopBridge.onOpenSession(id => {
      setSelectedId(id);
      setSidebarOpen(false);
      void refreshSessions();
    });
    void desktopBridge.readState().then(value => {
      if (active && !receivedState) setDesktopState(value);
    }).catch(cause => { if (active) setOperationError(errorMessage(cause)); });
    return () => { active = false; stopState(); stopOpen(); };
  }, [refreshSessions]);

  async function toggleDesktopMount() {
    if (!desktopBridge || !selectedId || desktopBusy) return;
    setDesktopBusy(true);
    setOperationError('');
    try {
      if (desktopState?.sessionId === selectedId) await desktopBridge.unmount();
      else await desktopBridge.mount(selectedId);
    } catch (cause) {
      setOperationError(errorMessage(cause));
    } finally {
      setDesktopBusy(false);
    }
  }

  useEffect(() => {
    try { if (selectedId) localStorage.setItem(selectionKey, selectedId); else localStorage.removeItem(selectionKey); } catch { /* Storage may be unavailable in private browser contexts. */ }
    setOperationError('');
    setUploadNotice('');
    setSending(false);
    setReply(null);
    setRecipient(null);
    setStopping(false);
    setChangingModel(false);
    modelLock.current = false;
    submitLock.current = false;
    stopLock.current = false;
    stickToBottom.current = true;
    setAwayFromBottom(false);
    setThreadTarget(null);
    setResending('');
    setDragging(false);
    setPicker(null);
    setPlusMenu(false);
    const requests = operations.current;
    return () => { for (const controller of requests) controller.abort(); requests.clear(); };
  }, [selectedId]);

  useEffect(() => {
    if (!running) { setStopping(false); stopLock.current = false; }
  }, [running]);

  useEffect(() => {
    // Overlay panes (sidebar drawer, narrow-window detail pane) trap focus and close on Escape.
    if (!sidebarOpen && !detailOverlay) return;
    const pane = document.querySelector<HTMLElement>(sidebarOpen ? '.sidebar' : '.detail-pane');
    const previousFocus = document.activeElement;
    pane?.querySelector<HTMLElement>('button:not([disabled])')?.focus();
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (sidebarOpen) setSidebarOpen(false); else setDetailTab(null);
      } else if (event.key === 'Tab') {
        const controls = Array.from(pane?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary, [tabindex="0"]') ?? []).filter(control => control.tabIndex >= 0 && control.getClientRects().length > 0);
        if (!controls.length) return;
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('keydown', handleKey);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, [sidebarOpen, detailOverlay]);


  useEffect(() => {
    const element = textArea.current;
    if (element) {
      element.style.height = 'auto';
      element.style.height = `${Math.min(element.scrollHeight, 176)}px`;
    }
  }, [draft]);

  useEffect(() => {
    if (stickToBottom.current && chatScroll.current) chatScroll.current.scrollTop = chatScroll.current.scrollHeight;
  }, [state.messages, state.tools, running]);


  function selectSession(id: string | null) {
    setSelectedId(id);
    setOperationError('');
    setUploadNotice('');
    setSidebarOpen(false);
    if (detailOverlay) setDetailTab(null);
  }

  function setDraft(value: string) {
    setDrafts(current => ({ ...current, [draftKey]: value }));
  }

  function createdSession(detail: SessionDetail) {
    void refreshSessions();
    if (!selectedId && draft) setDrafts(current => ({ ...current, new: '', [detail.session.id]: draft }));
    setNewTaskOpen(false);
    selectSession(detail.session.id);
    window.requestAnimationFrame(() => textArea.current?.focus());
  }

  function botCreated(id: string) {
    setPlugins(null);
    void refreshSessions();
    selectSession(id);
  }

  async function changeModel(model: string | undefined) {
    if (!selectedId || !session || running || sending || loading || uploading || modelLock.current) return;
    const id = selectedId;
    const controller = new AbortController();
    operations.current.add(controller);
    modelLock.current = true;
    setChangingModel(true);
    setOperationError('');
    try {
      const result = await api<{ session: Session }>(`/api/sessions/${encodeURIComponent(id)}/model`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model ?? null }), signal: controller.signal,
      });
      if (controller.signal.aborted || selectedRef.current !== id) return;
      setSessions(current => current.map(item => item.id === id ? { ...item, ...result.session } : item));
      reload();
      void refreshSessions();
    } catch (cause) {
      if (!controller.signal.aborted && selectedRef.current === id) setOperationError(errorMessage(cause));
    } finally {
      operations.current.delete(controller);
      if (!controller.signal.aborted && selectedRef.current === id) { modelLock.current = false; setChangingModel(false); }
    }
  }

  const promptFor = (item: Outgoing) => withAttachments(item.text, item.attachments);

  function postOutgoing(id: string, item: Outgoing, signal: AbortSignal) {
    const text = promptFor(item);
    return api<{ turnId: string; queued: boolean }>(item.recipient ? `/api/product/bots/${encodeURIComponent(id)}/handoff` : `/api/sessions/${encodeURIComponent(id)}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item.recipient ? { recipientId: item.recipient, text } : { text, replyTo: item.replyTo?.eventId, mode: item.mode }), signal,
    });
  }

  /** A lost response (network error) may still have been accepted; the durable transcript decides, so a resend never duplicates a turn. */
  async function acceptedSince(id: string, item: Outgoing, since: number): Promise<boolean> {
    if (item.recipient) return false;
    const text = promptFor(item).trim();
    const detail = await api<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`).catch(() => null);
    return Boolean(detail?.events.some(event => event.type === 'user' && event.text === text && Date.parse(event.at) >= since - 2000));
  }

  function afterAccepted(id: string, item: Outgoing, result: { turnId: string; queued: boolean } | null, fromComposer: boolean) {
    if (result && !result.queued && !item.recipient) acceptTurn(id, result.turnId);
    setQueueRevision(value => value + 1);
    setUploadNotice(item.recipient ? t('봇에게 전달했습니다.', 'Handed off to bot.') : result?.queued ? t('추가 지시를 대기열에 넣었습니다.', 'Additional instruction queued.') : result ? '' : t('이미 전달된 메시지입니다.', 'The message had already been delivered.'));
    if (fromComposer) {
      setReply(null); setRecipient(null);
      setDrafts(current => current[id] === item.text ? { ...current, [id]: '' } : current);
      setAttachments(current => ({ ...current, [id]: (current[id] ?? []).filter(entry => !(entry.status === 'attached' && item.attachments.includes(entry.name))) }));
    }
    stickToBottom.current = true;
    setAwayFromBottom(false);
    onSessionActivity();
  }

  async function sendMessage(event?: FormEvent) {
    event?.preventDefault();
    if ((!draft.trim() && !attachedNames.length) || submitLock.current || modelLock.current || uploading || loading) return;
    if (!selectedId) { setNewTaskOpen(true); return; }
    if (!session) return;
    if (attachmentsBusy) { setOperationError(t('첨부 파일 업로드가 끝난 뒤 보내 주세요.', 'Wait for attachments to finish uploading.')); return; }
    if (sendBlocker) { setOperationError(sendBlocker); return; }
    const outgoing: Outgoing = { text: draft, attachments: attachedNames, ...(reply ? { replyTo: reply } : {}), ...(recipient ? { recipient } : {}), mode: sendMode };
    if (promptFor(outgoing).length > (recipient ? 20000 : maxPromptLength)) { setOperationError(recipient ? t('봇 전달 메시지는 첨부 목록을 포함해 20,000자 이내여야 합니다.', 'Handoff messages, including the attachment list, must be at most 20,000 characters.') : t('메시지는 첨부 목록을 포함해 32,000자 이내로 입력해 주세요.', 'Messages, including the attachment list, must be at most 32,000 characters.')); return; }
    const id = selectedId;
    const attemptedAt = Date.now();
    const controller = new AbortController();
    operations.current.add(controller);
    submitLock.current = true;
    setSending(true);
    setOperationError('');
    setUploadNotice('');
    try {
      const result = await postOutgoing(id, outgoing, controller.signal);
      if (controller.signal.aborted || selectedRef.current !== id) return;
      afterAccepted(id, outgoing, result, true);
    } catch (cause) {
      // Aborted by switching conversations: the outcome is unknown, so the draft stays in place.
      if (controller.signal.aborted) return;
      if (cause instanceof TypeError && await acceptedSince(id, outgoing, attemptedAt)) { if (selectedRef.current === id) afterAccepted(id, outgoing, null, true); return; }
      setFailedSends(current => [...current, { id: crypto.randomUUID(), sessionId: id, ...outgoing, error: errorMessage(cause), at: new Date(attemptedAt).toISOString() }]);
      setDrafts(current => current[id] === outgoing.text ? { ...current, [id]: '' } : current);
      setAttachments(current => ({ ...current, [id]: (current[id] ?? []).filter(entry => !(entry.status === 'attached' && outgoing.attachments.includes(entry.name))) }));
      if (selectedRef.current === id) { setReply(null); setRecipient(null); }
    } finally {
      operations.current.delete(controller);
      if (!controller.signal.aborted && selectedRef.current === id) { submitLock.current = false; setSending(false); }
    }
  }

  async function resendFailed(item: FailedSend) {
    if (submitLock.current || !session || item.sessionId !== selectedId) return;
    if (sendBlocker) { setFailedSends(current => current.map(entry => entry.id === item.id ? { ...entry, error: sendBlocker } : entry)); return; }
    const id = item.sessionId;
    const controller = new AbortController();
    operations.current.add(controller);
    submitLock.current = true;
    setResending(item.id);
    setOperationError('');
    try {
      if (await acceptedSince(id, item, Date.parse(item.at))) {
        setFailedSends(current => current.filter(entry => entry.id !== item.id));
        if (selectedRef.current === id) afterAccepted(id, item, null, false);
        return;
      }
      const result = await postOutgoing(id, item, controller.signal);
      setFailedSends(current => current.filter(entry => entry.id !== item.id));
      if (!controller.signal.aborted && selectedRef.current === id) afterAccepted(id, item, result, false);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (cause instanceof TypeError && await acceptedSince(id, item, Date.parse(item.at))) { setFailedSends(current => current.filter(entry => entry.id !== item.id)); return; }
      setFailedSends(current => current.map(entry => entry.id === item.id ? { ...entry, error: errorMessage(cause) } : entry));
    } finally {
      operations.current.delete(controller);
      if (!controller.signal.aborted && selectedRef.current === id) { submitLock.current = false; setResending(''); }
    }
  }

  function editFailed(item: FailedSend) {
    setFailedSends(current => current.filter(entry => entry.id !== item.id));
    setDrafts(current => ({ ...current, [item.sessionId]: [current[item.sessionId], item.text].filter(Boolean).join('\n\n') }));
    setAttachments(current => {
      const existing = current[item.sessionId] ?? [];
      const restored = item.attachments.filter(name => !existing.some(entry => entry.name === name)).map((name): AttachmentRef => ({ id: crypto.randomUUID(), name, size: 0, status: 'attached' }));
      return { ...current, [item.sessionId]: [...existing, ...restored] };
    });
    setReply(item.replyTo ?? null);
    setRecipient(item.recipient ?? null);
    window.requestAnimationFrame(() => textArea.current?.focus());
  }

  async function stopRun() {
    if (!selectedId || !running || stopLock.current) return;
    const id = selectedId;
    const controller = new AbortController();
    operations.current.add(controller);
    stopLock.current = true;
    setStopping(true);
    setOperationError('');
    try {
      await api<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST', signal: controller.signal });
      if (!controller.signal.aborted && selectedRef.current === id) onSessionActivity();
    } catch (cause) {
      if (!controller.signal.aborted && selectedRef.current === id) { setOperationError(errorMessage(cause)); setStopping(false); stopLock.current = false; }
    } finally { operations.current.delete(controller); }
  }

  function updateAttachment(sessionId: string, itemId: string, patch: Partial<AttachmentRef>) {
    setAttachments(current => ({ ...current, [sessionId]: (current[sessionId] ?? []).map(item => item.id === itemId ? { ...item, ...patch } : item) }));
  }

  /** One upload at a time through the existing workspace endpoint (20 MB, idle session, never overwrites). */
  async function pumpUploads() {
    if (uploadLock.current) return;
    uploadLock.current = true;
    setUploading(true);
    // Existing workspace names, refreshed per conversation and after any failure.
    let takenFor = '';
    let taken = new Set<string>();
    try {
      for (let itemId = uploadQueue.current.shift(); itemId; itemId = uploadQueue.current.shift()) {
        const entry = pendingFiles.current.get(itemId);
        if (!entry) continue;
        if (selectedRef.current !== entry.sessionId) { updateAttachment(entry.sessionId, itemId, { status: 'failed', error: t('대화를 전환해 업로드하지 않았습니다.', 'Not uploaded because you switched conversations.') }); continue; }
        if (entry.file.size > maxUploadBytes) { updateAttachment(entry.sessionId, itemId, { status: 'failed', error: t('최대 20 MB까지 첨부할 수 있습니다.', 'Attachments are limited to 20 MB.') }); continue; }
        const controller = new AbortController();
        operations.current.add(controller);
        try {
          if (takenFor !== entry.sessionId) {
            const listing = await api<{ files: WorkspaceFile[] }>(`/api/sessions/${encodeURIComponent(entry.sessionId)}/files`, { signal: controller.signal });
            taken = new Set(listing.files.map(file => file.path));
            takenFor = entry.sessionId;
          }
          const name = uniqueName(entry.name, taken);
          taken.add(name);
          updateAttachment(entry.sessionId, itemId, { name, status: 'pending', error: undefined });
          await api<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(entry.sessionId)}/files?name=${encodeURIComponent(name)}`, {
            method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: entry.file, signal: controller.signal,
          });
          pendingFiles.current.delete(itemId);
          updateAttachment(entry.sessionId, itemId, { name, status: 'attached', error: undefined });
        } catch (cause) {
          updateAttachment(entry.sessionId, itemId, { status: 'failed', error: controller.signal.aborted ? t('업로드가 중단되었습니다.', 'Upload was interrupted.') : errorMessage(cause) });
          takenFor = '';
        } finally { operations.current.delete(controller); }
      }
    } finally {
      uploadLock.current = false;
      setUploading(false);
    }
  }

  function addFiles(files: File[]) {
    if (!files.length) return;
    if (!selectedId || !session) { setOperationError(t('먼저 대화를 선택하거나 만들어 주세요.', 'Select or create a conversation first.')); return; }
    const id = selectedId;
    const items = files.map((file): AttachmentRef => {
      const item: AttachmentRef = { id: crypto.randomUUID(), name: attachmentName(file), size: file.size, status: 'pending' };
      pendingFiles.current.set(item.id, { sessionId: id, file, name: item.name });
      return item;
    });
    setOperationError('');
    setAttachments(current => ({ ...current, [id]: [...(current[id] ?? []), ...items] }));
    uploadQueue.current.push(...items.map(item => item.id));
    void pumpUploads();
  }

  function retryAttachment(itemId: string) {
    const entry = pendingFiles.current.get(itemId);
    if (!entry) return;
    updateAttachment(entry.sessionId, itemId, { status: 'pending', error: undefined });
    uploadQueue.current.push(itemId);
    void pumpUploads();
  }

  function removeAttachment(itemId: string) {
    pendingFiles.current.delete(itemId);
    uploadQueue.current = uploadQueue.current.filter(id => id !== itemId);
    setAttachments(current => ({ ...current, [draftKey]: (current[draftKey] ?? []).filter(item => item.id !== itemId) }));
  }

  function pickFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    addFiles(files);
  }

  function pasteFiles(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files);
    // Rich clipboard content (HTML with embedded images) pastes as text; bare files and screenshots become attachments.
    if (!files.length || event.clipboardData.getData('text/html')) return;
    event.preventDefault();
    addFiles(files);
  }

  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer.types).includes('Files');
  function dropFiles(event: DragEvent<HTMLElement>) {
    if (!hasFiles(event)) return;
    event.preventDefault();
    setDragging(false);
    addFiles(Array.from(event.dataTransfer.files));
  }

  function applyEdit(edit: TextEdit) {
    setDraft(edit.value);
    window.requestAnimationFrame(() => { const element = textArea.current; if (element) { element.focus(); element.setSelectionRange(edit.start, edit.end); } });
  }

  function format(kind: FormatKind) {
    const element = textArea.current;
    if (!element || element.disabled) return;
    applyEdit(applyFormat(draft, element.selectionStart, element.selectionEnd, kind));
  }

  function composerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const kind = shortcutFormat(event);
    if (kind) { event.preventDefault(); event.stopPropagation(); format(kind); return; }
    if (event.key !== 'Enter') return;
    const element = event.currentTarget;
    if (event.metaKey || event.ctrlKey) { event.preventDefault(); void sendMessage(); return; }
    if (element.selectionStart === element.selectionEnd) {
      const edit = continueList(draft, element.selectionStart);
      if (edit) { event.preventDefault(); applyEdit(edit); return; }
    }
    if (!event.shiftKey) { event.preventDefault(); void sendMessage(); }
  }

  const currentBot = session || summary;
  const providerName = currentBot?.provider === 'codex' ? 'Codex' : 'Claude Agent';
  // Automatic runs that found nothing to report leave no trace in the chat.
  const transcript = useMemo(() => [
    ...state.messages.filter(message => !state.quietTurns[message.turnId]).map(message => ({ kind: 'message' as const, value: message })),
    ...state.tools.filter(tool => !state.quietTurns[tool.turnId]).map(tool => ({ kind: 'tool' as const, value: tool })),
    ...state.contextResets.map(reset => ({ kind: 'reset' as const, value: reset })),
  ].sort((a, b) => a.value.order - b.value.order), [state.messages, state.tools, state.contextResets, state.quietTurns]);
  const lastMessage = state.messages.at(-1);
  const streamingKey = running && lastMessage?.role === 'assistant' && lastMessage.turnId === session?.activeTurnId ? lastMessage.key : null;
  // Consecutive tool calls (internal ToolSearch lookups hidden) render as one collapsible step group.
  // A routine run's steps fold into its one-line entry instead of showing in the chat.
  const routineSteps = useMemo(() => {
    const turns = new Set(state.messages.filter(message => message.source === 'routine').map(message => message.turnId));
    const steps = new Map<string, (typeof state.tools)[number][]>();
    for (const tool of state.tools) if (turns.has(tool.turnId) && !hiddenTool(tool)) steps.set(tool.turnId, [...(steps.get(tool.turnId) ?? []), tool]);
    return steps;
  }, [state.messages, state.tools]);
  const displayTranscript = useMemo(() => {
    type Entry = (typeof transcript)[number];
    const out: (Exclude<Entry, { kind: 'tool' }> | { kind: 'tools'; value: { key: string; at: string; tools: (typeof state.tools)[number][] } })[] = [];
    for (const entry of transcript) {
      if (entry.kind !== 'tool') { out.push(entry); continue; }
      if (hiddenTool(entry.value) || routineSteps.has(entry.value.turnId)) continue;
      const last = out.at(-1);
      if (last?.kind === 'tools') last.value.tools.push(entry.value);
      else out.push({ kind: 'tools', value: { key: entry.value.key, at: entry.value.at, tools: [entry.value] } });
    }
    return out;
  }, [transcript, routineSteps]);
  const activeTool = running ? state.tools.findLast(tool => tool.turnId === session?.activeTurnId && tool.status === 'running') : undefined;
  const presenceMood: PresenceMood = running ? activeTool ? 'tool' : streamingKey && transcript.at(-1)?.kind === 'message' ? 'writing' : 'thinking'
    : session?.status === 'failed' ? 'failed' : session?.status === 'completed' ? 'done' : 'idle';
  const openArtifact = useCallback((path: string) => { if (selectedId) setArtifact({ sessionId: selectedId, path }); }, [selectedId, setArtifact]);
  const openArtifactIn = useCallback((sessionId: string, path: string) => setArtifact({ sessionId, path }), [setArtifact]);
  const branchIds = useMemo(() => new Set(threads.map(thread => thread.branchSessionId)), [threads]);
  const rosterBots = useMemo(() => sessions.filter(bot => !branchIds.has(bot.id)), [sessions, branchIds]);
  const selectedBranch = threads.find(thread => thread.branchSessionId === selectedId);
  const sessionFailures = failedSends.filter(item => item.sessionId === selectedId);
  const skillMatch = /^\s*\/([a-z][a-z0-9-]*)(?=\s|$)/.exec(draft);
  const skillReference = skillMatch ? { name: skillMatch[1], known: skills.some(skill => skill.name === skillMatch[1]) } : undefined;
  const canSend = Boolean(draft.trim() || attachedNames.length) && !attachmentsBusy;

  function toggleDetail(tab: BotDetailTab) {
    setDetailTab(current => current === tab ? null : tab);
    setSidebarOpen(false);
  }

  function openTarget(target: PanelTarget) {
    setSidebarOpen(false);
    if (target.surface === 'plugins') setPlugins({ page: target.page });
    else if (target.surface === 'settings') setSettings({ page: target.page });
    else setDetailTab(target.page);
  }

  function toggleSidebar() {
    setSidebarAnimating(true);
    window.setTimeout(() => setSidebarAnimating(false), 200);
    // A window too narrow for the expanded sidebar opens it as an overlay instead.
    if (mobile || (compact && windowWidth < sidebarWidth + sidebar.mainMin)) setSidebarOpen(value => !value);
    else setCollapsed(value => !value);
  }
  toggleSidebarRef.current = toggleSidebar;
  jumpToBotRef.current = slot => {
    const order = rosterOrder(rosterBots, sections);
    const bot = slot === 9 ? order.at(-1) : order[slot - 1];
    if (bot) selectSession(bot.id);
  };

  /** Drag the sidebar edge: 240–400px; dragging below 210px collapses to the rail, past 220px from the rail expands. */
  function resizeSidebar(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('is-resizing');
    const startWidth = sidebarWidth;
    const move = (next: globalThis.PointerEvent) => {
      // Collapsing keeps the last expanded width, so ⌘B restores it.
      if (next.clientX < (compact ? sidebar.expandAbove : sidebar.collapseBelow)) { setCollapsed(true); setSidebarWidth(startWidth); return; }
      setCollapsed(false);
      setSidebarWidth(Math.round(Math.min(sidebar.max, Math.max(sidebar.min, next.clientX))));
    };
    const end = () => { handle.removeEventListener('pointermove', move); document.body.classList.remove('is-resizing'); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end, { once: true });
    handle.addEventListener('pointercancel', end, { once: true });
  }

  function resizeDetail(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('is-resizing');
    const move = (next: globalThis.PointerEvent) => setDetailWidth(Math.round(Math.min(detail.max, Math.max(detail.min, window.innerWidth - next.clientX))));
    const end = () => { handle.removeEventListener('pointermove', move); document.body.classList.remove('is-resizing'); };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end, { once: true });
    handle.addEventListener('pointercancel', end, { once: true });
  }

  const botName = summary?.profile.label || currentBot?.title || '';
  // Not disabled while sending: disabling a focused textarea drops focus to <body>. It is read-only instead.
  const composerDisabled = Boolean(selectedId && (!session || loading));
  useEffect(() => {
    if (composerDisabled || !composerFocusWanted.current) return;
    const active = document.activeElement;
    // Never steal focus from another control or from a text selection the user is making.
    if ((active === null || active === document.body) && (window.getSelection()?.isCollapsed ?? true)) textArea.current?.focus();
  }, [composerDisabled]);
  const shortcutKey = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
  const plusItems: { id: string; icon: IconName; label: string; disabled?: boolean; pressed?: boolean; run: () => void }[] = [
    { id: 'attach', icon: 'paperclip', label: t('파일 첨부 · 파일당 최대 20 MB', 'Attach files · up to 20 MB each'), disabled: !session || running || sending || loading || changingModel, run: () => fileInput.current?.click() },
    { id: 'format', icon: 'text-b', label: formatBar ? t('서식 도구 숨기기', 'Hide formatting') : t('서식 도구 표시', 'Show formatting'), pressed: formatBar, run: () => setFormatBar(value => !value) },
    ...(selectedId ? [
      { id: 'bots', icon: 'at' as const, label: t('다른 봇에게 전달 (@)', 'Hand off to a bot (@)'), run: () => setPicker('bots') },
      { id: 'skills', icon: 'skills' as const, label: t('스킬 사용 (/)', 'Use a skill (/)'), run: () => setPicker('skills') },
      { id: 'voice', icon: 'speaker-waves' as const, label: voiceOpen ? t('음성 패널 닫기', 'Close voice panel') : t('음성 대화 및 받아쓰기', 'Voice and dictation'), pressed: voiceOpen, run: () => setVoiceOpen(value => !value) },
    ] : []),
    ...(running ? [
      { id: 'queue', icon: 'hourglass' as const, label: t('추가 지시: 완료 후 보내기', 'Additional instruction: after current turn'), pressed: sendMode === 'queue', run: () => setSendMode('queue') },
      { id: 'interrupt', icon: 'zap' as const, label: t('추가 지시: 중단하고 새 지시', 'Additional instruction: interrupt'), pressed: sendMode === 'interrupt', run: () => setSendMode('interrupt') },
    ] : []),
  ];
  let previousAt = 0;

  const accountMenuItems = <div className="account-menu" role="menu" aria-label={t('설정 및 계정', 'Settings and account')}>
    {settingsPages.map(page => <button key={page.id} role="menuitem" onClick={() => { setAccountMenu(false); setSettings({ page: page.id }); }}><Icon name={page.icon} size={16} /><span>{t(page.ko, page.en)}</span>{page.id === 'general' && <kbd>{shortcutKey},</kbd>}</button>)}
    <hr />
    <button role="menuitem" onClick={() => { setAccountMenu(false); setPaletteOpen(true); }}><Icon name="search" size={16} /><span>{t('검색 및 명령', 'Search and commands')}</span><kbd>{shortcutKey}K</kbd></button>
    <button role="menuitem" onClick={() => { setAccountMenu(false); setOnboardingOpen(true); }}><Icon name="compass" size={16} /><span>{t('시작 가이드', 'Getting started')}</span></button>
  </div>;

  return <div className={`app-shell${desktopBridge ? ` desktop-app desktop-${desktopBridge.platform}` : ''}${compact ? ' sidebar-compact' : ''}${mobile ? ' mobile' : ''}${detailTab ? ' details-open' : ''}${detailOverlay ? ' details-overlay' : ''}`} data-sidebar-animating={sidebarAnimating || undefined} style={{ gridTemplateColumns: `${sidebarColumn}px minmax(0, 1fr) ${detailTab && !detailOverlay ? `${detailWidth}px` : 'auto'}`, ['--sand-sidebar-width' as string]: `${sidebarColumn}px`, ['--detail-width' as string]: detailTab && !detailOverlay ? `${detailWidth}px` : '0px' }}>
    <a className="skip-link" href="#composer">{t('메시지 작성으로 건너뛰기', 'Skip to composer')}</a>
    {(sidebarOpen || detailOverlay) && <button className="pane-backdrop" aria-label={t('열린 패널 닫기', 'Close open panel')} onClick={() => { setSidebarOpen(false); setDetailTab(null); }} />}
    <aside className={`sidebar${compact && !sidebarOpen ? ' compact' : ''}${sidebarOpen ? ' is-open' : ''}`} aria-label={t('봇 목록', 'Bots')} style={sidebarOpen ? { width: sidebarWidth } : undefined}>
      <div className="sidebar-header">
        <button className="sand-icon-button sidebar-toggle" aria-label={t('사이드바 접기/펼치기', 'Toggle compact sidebar')} title={`${t('사이드바 접기/펼치기', 'Toggle compact sidebar')} · ${shortcutKey}B`} aria-expanded={!compact || sidebarOpen} onClick={toggleSidebar}><Icon name="layout-sidebar-left" size={16} /></button>
        <span className="sidebar-header-spacer" />
        {compact && !sidebarOpen && <button className="sand-icon-button" aria-label={t('검색', 'Search')} title={`${t('검색', 'Search')} · ${shortcutKey}K`} onClick={() => setPaletteOpen(true)}><Icon name="search" size={16} /></button>}
        <button className="sand-icon-button" aria-label={t('새 봇', 'New bot')} title={`${t('새 봇', 'New bot')} · ⇧${shortcutKey}N`} onClick={() => { setSidebarOpen(false); setNewTaskOpen(true); }}><Icon name="plus" size={16} /></button>
      </div>
      {(!compact || sidebarOpen) && <button className="sidebar-search" onClick={() => setPaletteOpen(true)} aria-label={t('검색 및 명령', 'Search and commands')}><Icon name="search" size={14} /><span>{t('검색', 'Search')}</span><kbd>{shortcutKey}K</kbd></button>}
      <nav className="roster" aria-label={t('봇', 'Bots')}>
        {sessionsLoading ? <div className="sidebar-empty" role="status"><Icon name="loading" size={16} /><p>{t('불러오는 중', 'Loading')}</p></div> : sessionsError ? <div className="sidebar-error" role="alert"><p>{sessionsError}</p><button className="sand-button" data-variant="ghost" onClick={() => void refreshSessions()}>{t('다시 시도', 'Retry')}</button></div> : rosterBots.length === 0 ? <div className="sidebar-empty"><p>{t('첫 봇을 만들어 보세요', 'Create your first bot')}</p><button className="sand-button" onClick={() => setNewTaskOpen(true)}><Icon name="plus" size={14} />{t('새 봇', 'New bot')}</button></div> : <BotRoster bots={rosterBots} sections={sections} selectedId={selectedId} compact={compact && !sidebarOpen} onSelect={selectSession} onDetails={id => { selectSession(id); setDetailTab('settings'); }} t={t} locale={locale} />}
      </nav>
      <footer className="sidebar-footer">
        <button className="sidebar-footer-row" onClick={() => { setSidebarOpen(false); setPlugins({}); }} aria-label={`${t('플러그인', 'Plugins')} ${pluginCount}`} title={t('플러그인', 'Plugins')}><span className="footer-icon"><Icon name="plug" size={16} /></span><span className="footer-label">{t('플러그인', 'Plugins')}</span>{pluginCount > 0 && <span className="footer-count">{pluginCount}</span>}</button>
        <div className="account-anchor">
          <button className="sidebar-footer-row" aria-haspopup="menu" aria-expanded={accountMenu} onClick={() => setAccountMenu(value => !value)} title={t('설정', 'Settings')}><span className="footer-icon account-avatar"><Icon name="settings-gear" size={16} /></span><span className="footer-label">{t('설정', 'Settings')}</span>{conversationFeatures.approvals.length > 0 && <span className="footer-count attention" title={t('승인 대기', 'Pending approvals')}>{conversationFeatures.approvals.length}</span>}</button>
          {accountMenu && accountMenuItems}
        </div>
      </footer>
      {!mobile && !sidebarOpen && <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label={t('사이드바 너비 조절', 'Resize sidebar')} onPointerDown={resizeSidebar} onDoubleClick={() => { setCollapsed(false); setSidebarWidth(sidebar.default); }} />}
    </aside>

    <main className="main-pane" onDragEnter={event => { if (hasFiles(event)) { event.preventDefault(); setDragging(true); } }} onDragOver={event => { if (hasFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = session ? 'copy' : 'none'; } }} onDragLeave={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false); }} onDrop={dropFiles}>
      {dragging && <div className="drop-overlay" aria-hidden="true"><Icon name="upload" size={24} /><p>{session ? t('여기에 놓으면 다음 메시지에 첨부됩니다 · 파일당 최대 20 MB', 'Drop to attach to the next message · up to 20 MB each') : t('먼저 대화를 선택하거나 만들어 주세요.', 'Select or create a conversation first.')}</p></div>}
      <header className="chat-header">
        {mobile && <button className="sand-icon-button" aria-label={t('봇 목록 열기', 'Open bots')} aria-expanded={sidebarOpen} onClick={() => { setSidebarOpen(true); setDetailTab(null); }}><Icon name="layout-sidebar-left" size={16} /></button>}
        {currentBot ? <button className="chat-title" onClick={() => toggleDetail('overview')} aria-expanded={detailTab === 'overview'} aria-label={`${botName}: ${t('봇 정보', 'Bot details')}`}><BotAvatar profile={summary?.profile} id={currentBot.id} title={currentBot.title} size={24} decorative /><span>{botName}</span></button> : <span className="chat-title"><MyBotIcon /><span>My-bot</span></span>}
        {currentBot && <div className="chat-model" title={session?.resolvedModel ? `SDK: ${session.resolvedModel}` : undefined}><ModelPicker key={currentBot.id} provider={currentBot.provider} model={currentBot.model} disabled={!session || running || sending || uploading || loading || changingModel} onChange={model => void changeModel(model)} /></div>}
        <div className="chat-header-actions">
          <SetupNotice serverError={healthError} botLogin={botLogin} openSignal={setupSignal} onDetails={() => setSettings({ page: 'setup' })} onAccounts={openAccounts} onRetry={() => void refreshHealth()} onSettled={() => void refreshHealth()} t={t} />
          <UpdateIndicator />
          {desktopBridge && selectedId && <button className="sand-icon-button" aria-label={desktopState?.sessionId === selectedId ? t('바탕화면에서 제거', 'Remove from desktop') : t('바탕화면에 띄우기', 'Float on desktop')} title={desktopState?.sessionId === selectedId ? t('바탕화면에서 제거', 'Remove from desktop') : t('바탕화면에 띄우기', 'Float on desktop')} aria-pressed={desktopState?.sessionId === selectedId} disabled={desktopBusy} onClick={() => void toggleDesktopMount()}><Icon name="app-window" size={16} /></button>}
          {/* The open detail pane carries its own header actions (settings, close), as in Grok Bot. */}
          {!detailTab && selectedId && <button className="sand-icon-button" aria-label={t('컴퓨터', 'Computer')} title={t('컴퓨터', 'Computer')} onClick={() => toggleDetail('computer')}><Icon name="display" size={16} /></button>}
          {!detailTab && <button className="sand-icon-button" aria-label={t('정보 패널 열기', 'Open details')} title={t('정보 패널 열기', 'Open details')} aria-expanded={false} onClick={() => setDetailTab('overview')}><Icon name="layout-sidebar-right" size={16} /></button>}
        </div>
      </header>
      <div className="chat-banners">
        {selectedId && connection === 'reconnecting' && <div className="connection-banner" role="status"><Icon name="loading" size={14} />{t('실시간 연결을 복구하고 있습니다.', 'Restoring live connection.')}</div>}
        <NativeAppsIndicator t={t} />
        {selectedBranch && <div className="thread-banner"><Icon name="chat-bubbles" size={14} /><span>{t('스레드 대화입니다. 원본 대화의 파일과 외부 작업은 복제되지 않았습니다.', 'This is a thread. Files and external effects of the original conversation were not copied.')}</span><button className="text-button" onClick={() => { selectSession(selectedBranch.parentSessionId); setJumpEvent(selectedBranch.rootEventId); }}><Icon name="arrow-left" size={12} />{t('원본 대화로', 'Back to original')}</button></div>}
      </div>
      <div className="chat-scroll" ref={chatScroll} onScroll={() => { const element = chatScroll.current; if (element) { const away = element.scrollHeight - element.scrollTop - element.clientHeight > 110; stickToBottom.current = !away; setAwayFromBottom(away); } }}>
        {loading && selectedId ? <div className="chat-loading" role="status"><Icon name="loading" size={20} /><p>{t('대화를 불러오는 중입니다.', 'Loading conversation.')}</p></div> : sessionError && selectedId ? <div className="chat-load-error" role="alert"><Icon name="error" size={24} /><h2>{t('대화를 불러오지 못했습니다', 'Could not load conversation')}</h2><p>{sessionError}</p><button className="sand-button" onClick={reload}>{t('다시 불러오기', 'Reload')}</button></div> : <>
          {transcript.length === 0 && <section className="empty-stage" aria-labelledby="welcome-title">
            {currentBot ? <BotAvatar profile={summary?.profile} id={currentBot.id} title={currentBot.title} size={64} decorative /> : <MyBotIcon className="welcome-mark" />}
            <h1 id="welcome-title" className="sand-h2">{currentBot ? botName : t('무엇을 함께 해볼까요?', 'What shall we work on?')}</h1>
            <p className="welcome-description">{currentBot ? t(`${providerName} 봇입니다. 질문하고, 만들고, 다듬어 보세요. 대화와 작업 파일이 이곳에 남습니다.`, `A ${providerName} bot. Ask, create, and refine — your conversation and files stay here.`) : t('Claude 또는 Codex 봇을 만들고 나만의 작업을 시작하세요.', 'Create a Claude or Codex bot and start your own work.')}</p>
            <div className="prompt-suggestions">
              {([{ icon: 'sparkle', label: t('아이디어 구체화', 'Explore an idea'), prompt: t('아이디어를 실행 가능한 계획으로 구체화하고 싶어요. 먼저 필요한 질문을 해 주세요.', 'Help turn my idea into an actionable plan. Start by asking the necessary questions.') }, { icon: 'code', label: t('코드 함께 만들기', 'Build together'), prompt: t('만들고 싶은 기능이 있어요. 요구사항과 구현 방향을 함께 정리해 주세요.', 'Help me clarify the requirements and implementation for a feature I want to build.') }, { icon: 'file', label: t('내용 정리하기', 'Summarize'), prompt: t('아래 내용을 핵심 요약과 다음 할 일로 정리해 주세요.\\n\\n', 'Summarize the following into key points and next steps.\\n\\n') }] as const).map(({ icon, label, prompt }) => <button key={label} className="prompt-suggestion" disabled={running || sending || changingModel} onClick={() => { setDraft(prompt.replaceAll('\\n', '\n')); textArea.current?.focus(); }}><Icon name={icon} size={14} /><span>{label}</span></button>)}
            </div>
            {!selectedId && <button className="sand-button" data-variant="primary" onClick={() => setNewTaskOpen(true)}><Icon name="plus" size={14} />{t('새 봇 만들기', 'Create a bot')}</button>}
            <button className="text-button welcome-guide" onClick={() => setOnboardingOpen(true)}><Icon name="compass" size={14} />{t('역할별 시작 가이드', 'Getting-started guide by role')}</button>
          </section>}
          {transcript.length > 0 && currentBot && <BotPresence profile={summary?.profile} id={currentBot.id} title={currentBot.title} name={botName} mood={presenceMood}
            status={presenceMood === 'tool' ? activeTool && hiddenTool(activeTool) ? t('쓸 도구 찾는 중', 'Finding the right tool') : t(`${activeTool?.name ?? ''} 사용 중`, `Using ${activeTool?.name ?? ''}`) : presenceMood === 'writing' ? t('답변 쓰는 중', 'Writing') : presenceMood === 'thinking' ? t('생각하는 중', 'Thinking') : presenceMood === 'failed' ? t('실패했어요', 'Failed') : t('대기 중', 'Idle')} />}
          <div className="message-list">
            {displayTranscript.map(entry => {
              if (entry.kind === 'reset') {
                previousAt = Date.parse(entry.value.at);
                const summarized = entry.value.summarized;
                const size = (tokens: number) => `${Math.round(tokens / 1000).toLocaleString(locale)}k`;
                return <p className="date-separator context-reset" role="note" key={entry.value.key}><time dateTime={entry.value.at}>{dayLabel(previousAt, locale, t)}</time>{summarized
                  ? t(`맥락을 요약했습니다 (${size(summarized.beforeTokens)}${summarized.afterTokens !== undefined ? ` → ${size(summarized.afterTokens)}` : ''} 토큰) — 이전 세부 내용은 요약으로만 기억합니다`, `Context summarized (${size(summarized.beforeTokens)}${summarized.afterTokens !== undefined ? ` → ${size(summarized.afterTokens)}` : ''} tokens) — earlier details are remembered only as a summary`)
                  : t('새 맥락으로 시작 — 이전 대화는 화면에 남지만 모델은 기억하지 않습니다', 'Fresh context — earlier messages stay on screen, but the model no longer remembers them')}</p>;
              }
              const at = Date.parse(entry.value.at);
              const separator = !previousAt || new Date(previousAt).toDateString() !== new Date(at).toDateString() || at - previousAt > 3_600_000 ? dayLabel(at, locale, t) : '';
              previousAt = at;
              // A routine run shows as its name; the instructions it sent the bot stay folded.
              if (entry.kind === 'message' && entry.value.role === 'user' && entry.value.source === 'routine') {
                const routineItem = <details id={`message-${entry.value.order}`} key={`message:${entry.value.key}`} className="routine-run">
                  <summary><Icon name={running && session?.activeTurnId === entry.value.turnId ? 'loading' : 'clock'} size={12} /><span>{entry.value.label ? `${t('루틴', 'Routine')} · ${entry.value.label}` : t('루틴 실행', 'Routine run')}</span><time dateTime={entry.value.at}>{new Date(entry.value.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time></summary>
                  <div className="message-text">{entry.value.text}</div>
                  {(() => {
                    const steps = routineSteps.get(entry.value.turnId);
                    if (!steps) return null;
                    return steps.length === 1
                      ? <InlineTool tool={steps[0]!} turnStatus={state.turnStatuses[entry.value.turnId]} activeTurnId={running ? session?.activeTurnId : undefined} t={t} locale={locale} sessionId={selectedId ?? undefined} onArtifact={openArtifact} />
                      : <ToolGroup tools={steps} turnStatuses={state.turnStatuses} activeTurnId={running ? session?.activeTurnId : undefined} t={t} locale={locale} sessionId={selectedId ?? undefined} onArtifact={openArtifact} />;
                  })()}
                </details>;
                return separator ? [<p className="date-separator" key={`date:${entry.kind}:${entry.value.key}`}><time dateTime={entry.value.at}>{separator}</time></p>, routineItem] : routineItem;
              }
              const item = entry.kind === 'tools'
                ? entry.value.tools.length === 1
                  ? <InlineTool key={`tool:${entry.value.key}`} tool={entry.value.tools[0]!} turnStatus={state.turnStatuses[entry.value.tools[0]!.turnId]} activeTurnId={running ? session?.activeTurnId : undefined} t={t} locale={locale} sessionId={selectedId ?? undefined} onArtifact={openArtifact} />
                  : <ToolGroup key={`tools:${entry.value.key}`} tools={entry.value.tools} turnStatuses={state.turnStatuses} activeTurnId={running ? session?.activeTurnId : undefined} t={t} locale={locale} sessionId={selectedId ?? undefined} onArtifact={openArtifact} />
                : <article id={`message-${entry.value.order}`} tabIndex={-1} key={`message:${entry.value.key}`} className={`message ${entry.value.role}${entry.value.role === 'user' && entry.value.source ? ' incoming' : ''}`}>
                  {entry.value.role === 'error' && <Icon name="error" className="message-error-icon" size={16} />}
                  <div className="message-body">
                    {entry.value.role === 'user' && entry.value.source && <span className="message-source">{sourceLabel(entry.value.source, t)}</span>}
                    <div className="message-meta sr-only"><span>{entry.value.role === 'user' ? entry.value.source ? sourceLabel(entry.value.source, t) : t('나', 'You') : entry.value.role === 'error' ? t('실행 오류', 'Execution error') : botName || providerName}</span><time dateTime={entry.value.at}>{new Date(entry.value.at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}</time></div>
                    {(() => {
                      const sent = entry.value.role === 'user' ? splitAttachments(entry.value.text) : undefined;
                      const content = entry.value.role === 'assistant' ? <MessageMarkdown className="message-content markdown" text={entry.value.text} sessionId={selectedId} onArtifact={openArtifact} streaming={entry.value.key === streamingKey} t={t} />
                        : sent?.names.length && selectedId ? <>
                          <MessageAttachments sessionId={selectedId} names={sent.names} onOpen={openArtifact} />
                          {sent.text.trim() && <div className="message-content message-text">{sent.text}</div>}
                        </>
                        : <div className="message-content message-text">{entry.value.text}</div>;
                      if (!selectedId) return content;
                      if (entry.value.role === 'error') return <ErrorActions text={entry.value.text} at={entry.value.at} bubble={content} issue={issueReports.reports.find(item => item.eventId === entry.value.order)} locale={locale} onReport={() => setIssueTarget({ sessionId: selectedId, eventId: entry.value.order })} t={t} />;
                      const shown = entry.value.role === 'user' ? messagePreviewText(entry.value.text) : entry.value.text;
                      return <MessageActions sessionId={selectedId} eventId={entry.value.order} text={shown} at={entry.value.at} side={entry.value.role === 'user' ? 'start' : 'end'} bubble={content} annotation={conversationFeatures.annotations.find(item => item.eventId === entry.value.order)} threads={threads.filter(thread => thread.parentSessionId === selectedId && thread.rootEventId === entry.value.order)} threadable={Boolean(session)} prefs={reactionPrefs} locale={locale} onReply={() => { setReply({ eventId: entry.value.order, text: shown }); textArea.current?.focus(); }} onThread={() => setThreadTarget({ kind: 'new', rootEventId: entry.value.order, rootText: shown, rootRole: entry.value.role === 'user' ? 'user' : 'assistant' })} onOpenThread={thread => setThreadTarget({ kind: 'open', thread })} onChange={conversationFeatures.refresh} t={t} />;
                    })()}
                  </div>
                </article>;
              return separator ? [<p className="date-separator" key={`date:${entry.kind}:${entry.value.key}`}><time dateTime={entry.value.at}>{separator}</time></p>, item] : item;
            })}
            {selectedId && <InlineApprovals key={selectedId} sessionId={selectedId} requests={conversationFeatures.approvals} botName={conversationFeatures.approvalContext.botName} autoReview={conversationFeatures.approvalContext.autoReview} onChange={conversationFeatures.refresh} t={t} />}
            {selectedId && <ConnectorChatCards key={`connectors:${selectedId}`} sessionId={selectedId} />}
            <FailedSendCards items={sessionFailures} busy={resending} recipientLabel={id => sessions.find(item => item.id === id)?.profile.label || sessions.find(item => item.id === id)?.title || id} onResend={item => void resendFailed(item)} onEdit={editFailed} onDelete={id => setFailedSends(current => current.filter(item => item.id !== id))} t={t} locale={locale} />
            {running && <div className="turn-status running" role="status"><span className="typing-dots" aria-hidden="true"><i /><i /><i /></span><span>{stopping ? t('실행을 중지하고 있습니다', 'Stopping execution') : state.statusMessage || t('응답 중', 'Responding')}</span></div>}
            {session && !running && (session.status === 'failed' || session.status === 'cancelled') && <div className={`turn-status ${session.status}`} role="status"><Icon name={session.status === 'failed' ? 'error' : 'stop'} size={14} /><span>{statusLabels[session.status]}{state.statusMessage ? ` · ${state.statusMessage}` : ''}</span></div>}
          </div>
        </>}
      </div>
      <div className="composer-section">
        {awayFromBottom && <button className="jump-to-latest" onClick={() => { if (chatScroll.current) chatScroll.current.scrollTop = chatScroll.current.scrollHeight; stickToBottom.current = true; setAwayFromBottom(false); }}><Icon name="arrow-down" size={14} />{t('최근 메시지', 'Latest message')}</button>}
        <div className="composer-inner">
          {(preferencesError || conversationFeatures.error) && <p role="alert" className="feature-error">{preferencesError || conversationFeatures.error}</p>}
          {selectedId && <QueueStatus key={selectedId} sessionId={selectedId} revision={queueRevision} t={t} />}
          {reply && <div className="composer-reference"><Icon name="arrow-bend-up-left" size={14} /><span>{t('답장', 'Reply')}: {reply.text.slice(0, 160)}</span><button className="sand-icon-button" onClick={() => setReply(null)} aria-label={t('답장 취소', 'Cancel reply')}><Icon name="close" size={14} /></button></div>}
          <ReferenceChips recipient={recipient ? sessions.find(item => item.id === recipient)?.profile.label || sessions.find(item => item.id === recipient)?.title || recipient : undefined} skill={skillReference} onRemoveRecipient={() => setRecipient(null)} onRemoveSkill={() => setDraft(draft.replace(/^\s*\/[a-z][a-z0-9-]*\s?/, ''))} t={t} />
          <AttachmentChips items={sessionAttachments} sessionId={selectedId ?? undefined} onRemove={removeAttachment} onRetry={retryAttachment} t={t} />
          {voiceOpen && selectedId && <section className="composer-voice"><button className="sand-icon-button" onClick={() => setVoiceOpen(false)} aria-label={t('음성 패널 닫기', 'Close voice panel')}><Icon name="close" size={14} /></button><VoicePanel key={selectedId} sessionId={selectedId} onDictation={text => setDrafts(current => ({ ...current, [selectedId]: [current[selectedId], text].filter(Boolean).join(' ') }))} /></section>}
          {operationError && <div className="notice danger composer-notice" role="alert"><Icon name="error" size={14} /><p>{operationError}</p><button className="sand-icon-button" aria-label={t('오류 메시지 닫기', 'Dismiss error')} onClick={() => setOperationError('')}><Icon name="close" size={14} /></button></div>}
          {uploadNotice && <div className="upload-notice" role="status"><Icon name="check" size={14} /><span>{uploadNotice}</span><button className="sand-icon-button" aria-label={t('알림 닫기', 'Dismiss notice')} onClick={() => setUploadNotice('')}><Icon name="close" size={14} /></button></div>}
          {selectedId && sendBlocker && health && <button className="composer-blocker" onClick={() => botLogin ? openAccounts(botLogin) : setSetupSignal(signal => signal + 1)}><Icon name={botLogin ? 'key' : 'warning'} size={14} />{botLogin ? t(`${botLogin === 'claude' ? 'Claude' : 'Codex'} 로그인 필요`, `Sign in to ${botLogin === 'claude' ? 'Claude' : 'Codex'}`) : healthError ? t('서버 상태 확인 필요', 'Server check needed') : t('실행 환경 준비 필요', 'Environment setup needed')}</button>}
          <form className={`composer${running ? ' is-running' : ''}${formatBar ? ' has-format' : ''}`} onSubmit={event => void sendMessage(event)}>
            <label className="sr-only" htmlFor="composer">{t('에이전트에게 보낼 메시지', 'Message to agent')}</label>
            {selectedId && <ComposerPickers sessionId={selectedId} bots={rosterBots} draft={draft} revision={featureRevision} open={picker} onOpenChange={setPicker} onDraft={setDraft} onRecipient={setRecipient} onSkills={setSkills} t={t} />}
            {formatBar && <FormatToolbar disabled={composerDisabled} onFormat={format} t={t} />}
            <div className="composer-row">
              <div className="composer-plus-anchor">
                <button type="button" className="composer-plus" aria-label={t('첨부 및 도구', 'Attach and tools')} title={t('첨부 및 도구', 'Attach and tools')} aria-haspopup="menu" aria-expanded={plusMenu} onClick={() => setPlusMenu(value => !value)}><Icon name={uploading ? 'loading' : 'plus'} size={14} /></button>
                {plusMenu && <div className="composer-plus-menu" role="menu" aria-label={t('첨부 및 도구', 'Attach and tools')}>
                  {plusItems.map(item => <button key={item.id} type="button" role={item.pressed === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={item.pressed} disabled={item.disabled} onClick={() => { setPlusMenu(false); item.run(); }}><Icon name={item.icon} size={16} /><span>{item.label}</span>{item.pressed && <Icon name="check" size={14} className="menu-check" />}</button>)}
                  <p className="composer-shortcuts">Enter {t('전송', 'send')} · Shift+Enter {t('줄바꿈', 'new line')} · {shortcutKey}Enter {t('항상 전송', 'always send')}</p>
                </div>}
              </div>
              <textarea id="composer" className="composer-textarea" ref={textArea} placeholder={running ? t('추가 지시를 보내세요', 'Send an additional instruction') : selectedId ? t(`${botName}에게 메시지 보내기`, `Message ${botName}`) : t('어떤 작업을 시작할까요?', 'What would you like to work on?')} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={composerKeyDown} onPaste={pasteFiles} onFocus={() => { composerFocusWanted.current = true; }} onBlur={event => { if (event.relatedTarget) composerFocusWanted.current = false; }} rows={1} maxLength={maxPromptLength} spellCheck={spellCheck} disabled={composerDisabled} readOnly={sending} aria-busy={sending} />
              <div className="composer-submit">
                {draft.length > 30000 && <span className="char-count near-limit">{draft.length.toLocaleString(locale)} / 32,000</span>}
                {!health && !healthError && selectedId && <span className="composer-checking" role="status" title={t('실행 환경 확인 중', 'Checking environment')}><Icon name="loading" size={14} /></span>}
                {running && <button className="composer-round stop-button" type="button" onClick={() => void stopRun()} disabled={stopping} aria-label={t('현재 실행 및 대기열 중지', 'Stop current turn and queue')} title={t('현재 실행 및 대기열 중지', 'Stop current turn and queue')}><Icon name={stopping ? 'loading' : 'stop'} size={14} filled /></button>}
                {canSend || sending || !selectedId
                  ? <button className="composer-round send-button" type="submit" disabled={!canSend || sending || uploading || changingModel || Boolean(selectedId && (!session || loading))} aria-label={running ? t('추가 지시 보내기', 'Send additional instruction') : t('메시지 보내기', 'Send message')} title={running ? t('추가 지시 보내기', 'Send additional instruction') : t('메시지 보내기', 'Send message')}><Icon name={sending ? 'loading' : 'arrow-up'} size={16} /></button>
                  : <button className="composer-round mic-button" type="button" aria-label={t('음성', 'Voice')} title={t('음성 대화 및 받아쓰기', 'Voice and dictation')} aria-expanded={voiceOpen} onClick={() => setVoiceOpen(value => !value)}><Icon name="mic" size={16} /></button>}
              </div>
            </div>
          </form>
          <input className="sr-only" type="file" multiple tabIndex={-1} ref={fileInput} onChange={pickFiles} aria-label={t('업로드할 파일 선택', 'Choose files to upload')} disabled={!session || running || sending} />
        </div>
      </div>
    </main>

    {detailTab && <aside className={`detail-pane${detailOverlay ? ' overlay' : ''}`} aria-label={t('봇 정보', 'Bot details')} style={{ width: detailWidth }}>
      {!detailOverlay && <div className="detail-resize" role="separator" aria-orientation="vertical" aria-label={t('정보 패널 너비 조절', 'Resize details')} onPointerDown={resizeDetail} onDoubleClick={() => setDetailWidth(detail.default)} />}
      <BotDetailPane sessionId={selectedId} tab={detailTab} onTab={setDetailTab} onClose={() => setDetailTab(null)} state={state} onChange={() => { void refreshSessions(); reload(); }} onArtifact={openArtifact} t={t} />
    </aside>}
    {threadTarget && selectedId && currentBot && <ThreadPane key={threadTarget.kind === 'open' ? threadTarget.thread.id : `new:${threadTarget.rootEventId}`} parentId={selectedId} parentTitle={botName} provider={currentBot.provider} target={threadTarget} sendBlocker={sendBlocker} spellCheck={spellCheck} onCreated={thread => { setThreads(current => [...current, thread]); setThreadTarget({ kind: 'open', thread }); void refreshSessions(); }} onBack={rootEventId => { setThreadTarget(null); setJumpEvent(rootEventId); }} onClose={() => setThreadTarget(null)} onOpenFull={id => selectSession(id)} onArtifact={openArtifactIn} t={t} locale={locale} />}
    <PluginsDialog open={Boolean(plugins)} initialPage={plugins?.page} sessionId={selectedId} onClose={() => setPlugins(null)} onBotCreated={botCreated} t={t} />
    <SettingsDialog open={Boolean(settings)} initialPage={settings?.page} sessionId={selectedId} health={health} onAccounts={() => openAccounts()} onClose={() => setSettings(null)} t={t} />
    {paletteOpen && <CommandPalette bots={sessions} onSelect={(id, eventId) => { selectSession(id); setJumpEvent(eventId); }} onOpen={openTarget} onNew={() => setNewTaskOpen(true)} onAccounts={() => openAccounts()} onGuide={() => setOnboardingOpen(true)} onToggleSidebar={toggleSidebar} onArtifact={openArtifactIn} onClose={() => setPaletteOpen(false)} t={t} />}
    {artifact && <div className="artifact-drawer"><ArtifactPanel key={`${artifact.sessionId}\u0000${artifact.path}`} sessionId={artifact.sessionId} path={artifact.path} leaveGuard={artifactGuard} onClose={closeArtifact} /></div>}
    {issueTarget && <IssueDialog key={issueTarget.eventId} sessionId={issueTarget.sessionId} eventId={issueTarget.eventId} onClose={() => setIssueTarget(null)} onReported={report => { issueReports.add(report); setIssueTarget(null); }} t={t} />}
    {newTaskOpen && <NewSessionDialog health={health} onClose={() => setNewTaskOpen(false)} onCreated={createdSession} t={t} />}
    {setupOpen && <SetupDialog focus={setupProvider ?? undefined} health={health} loading={healthLoading} error={healthError} onRefresh={() => void refreshHealth()} onReadiness={() => { setSetupOpen(false); setSettings({ page: 'setup' }); }} onClose={() => setSetupOpen(false)} t={t} />}
    <TemplateImportConfirm onCreated={botCreated} />
    <WebAuthnConsent />
    <VoiceAutoReader sessionId={selectedId} />
    {onboardingOpen && <Onboarding onClose={() => { setOnboardingOpen(false); setFeatureRevision(value => value + 1); }} onPrompt={text => { setDraft(text); window.requestAnimationFrame(() => textArea.current?.focus()); }} onOpenPage={openTarget} onAccounts={() => openAccounts()} t={t} />}
  </div>;
}
