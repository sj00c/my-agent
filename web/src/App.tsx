import { ResultsFolderButton } from './ResultsFolderButton';
import { openActivity } from './activity';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, ClipboardEvent, DragEvent, FormEvent, KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { Health, Provider, Session, SessionDetail, SessionStatus, WorkspaceFile } from '../../shared/types';
import type { Effort } from '../../shared/models';
import type { DesktopState } from '../../shared/desktop';
import type { Skill } from '../../shared/automation';
import type { ThreadBranch } from '../../shared/threads';
import NewSessionDialog from './NewSessionDialog';
import SetupDialog from './SetupDialog';
import { SetupNotice } from './SetupNotice';
import { useSetupStatus } from './SetupPanel';
import { blockerSummary, environmentBlocker } from '../../shared/setup';
import { hiddenTool } from './InlineTool';
import ModelPicker from './ModelPicker';
import { InboxProviderSwitch } from './InboxProviderSwitch';
import { MyBotIcon } from './Icons';
import { api, errorMessage, useSession } from './use-session';

import type { BotSection, ProductBot } from '../../shared/product';
import { BotRoster, rosterOrder } from './BotRoster';
import { BotAvatar } from './BotAvatar';
import { BotPresence, type PresenceMood } from './BotPresence';
import { UpdateIndicator } from './UpdateIndicator';
import { CommandPalette } from './FeatureShell';
import { useEscapeLayer } from './escapeStack';
import { settingsPages, type BotDetailTab, type PanelTarget, type PluginsPage, type SettingsPage } from './panel-targets';
import { usePluginCount } from './plugin-count';
import { Transcript, type TranscriptEntry } from './Transcript';
import { InboxMailNotice } from './InboxMailNotice';
import { AttachmentChips, ComposerPickers, FailedSendCards, FormatToolbar, InlineApprovals, QueueStatus, ReferenceChips, useConversationFeatures, type AttachmentRef, type ComposerPicker, type FailedSend } from './ConversationFeatures';
import { ConnectorChatCards } from './ConnectorChatCards';
import { InitiativeCards } from './InitiativeCards';
import { applyFormat, continueList, shortcutFormat, type FormatKind, type TextEdit } from './composer-format';
import { withAttachments } from '../../shared/attachments';
import { ThreadPane, type ThreadTarget } from './ThreadPane';
import IssueDialog, { useIssueReports } from './IssueDialog';
import { TemplateImportConfirm } from './TemplateGallery';
import { WebAuthnConsent } from './WebAuthnConsent';
import { SecretRequestCards } from './SecretsPanel';
import { Icon, type IconName } from './Icon';
import { useShellPreferences } from './shell-locale';
import { PageCommentChips } from './PageCommentChips';
import { addPageComment, takePageComments, usePageComments, type PageCommentDraft } from './page-comments';
import { PAGE_COMMENTS_LEAD, pageCommentText, withPageComments } from '../../shared/pages';
import './feature-shell.css';

// Heavy surfaces load when first opened.
const ArtifactPanel = lazy(() => import('./ArtifactPanel'));
const BotDetailPane = lazy(() => import('./BotDetailPane'));
const PluginsDialog = lazy(() => import('./PluginsDialog'));
const SettingsDialog = lazy(() => import('./SettingsDialog'));

const selectionKey = 'agent-desk:selected-session';
const failedSendsKey = 'my-bot:failed-sends';
const attachmentsKey = 'my-bot:attachments';
const maxPromptLength = 32000;
const maxUploadBytes = 20 * 1024 * 1024;
const desktopBridge = window.agentDeskDesktop;

interface Outgoing { text: string; attachments: string[]; replyTo?: { eventId: number; text: string }; recipient?: string; mode: 'queue' | 'interrupt'; pageComments?: PageCommentDraft[] }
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
const THREAD_WIDTH = 440;
const sidebar = { default: 280, min: 240, max: 400, compact: 88, mainMin: 424, collapseBelow: 210, expandAbove: 220, widthKey: 'sand.sidebar.width', collapsedKey: 'sand.sidebar.collapsed' } as const;
const detail = { default: 340, min: 280, max: 560, widthKey: 'my-bot:detail.width' } as const;
const mobileWidth = 640;
const formatBarKey = 'my-bot:format-toolbar';
function storedNumber(key: string, fallback: number, min: number, max: number): number {
  try { const value = Number(localStorage.getItem(key)); return Number.isFinite(value) && value >= min && value <= max ? value : fallback; } catch { return fallback; }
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
    const close = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('.account-anchor, .composer-plus-anchor')) return;
      setAccountMenu(false); setPlusMenu(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [accountMenu, plusMenu]);
  useEscapeLayer(accountMenu || plusMenu, () => { setAccountMenu(false); setPlusMenu(false); }, 'menu');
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
  // The thread sits beside the conversation as its own column, so the chat header and composer stay usable. Only a
  // window too narrow for both lays it over the conversation (closed with its button or Escape).
  // When the window has no room for the conversation, the thread and the bot details together, the one opened last
  // stays and the other closes.
  const threadShown = Boolean(threadTarget && selectedId);
  const roomFor = (detail: boolean) => windowWidth - sidebarColumn - (detail ? detailWidth : 0) - THREAD_WIDTH >= sidebar.mainMin;
  const threadDocked = threadShown && roomFor(Boolean(detailTab) && !detailOverlay);
  useEscapeLayer(threadShown, () => setThreadTarget(null), 'detail');
  const openThread = (target: ThreadTarget) => { if (detailTab && !roomFor(true)) setDetailTab(null); setThreadTarget(target); };
  useEffect(() => { if (detailTab && !roomFor(true)) setThreadTarget(null); }, [detailTab]);
  const [issueTarget, setIssueTarget] = useState<{ sessionId: string; eventId: number } | null>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [issueRevision, setIssueRevision] = useState(0);
  const [skillRevision, setSkillRevision] = useState(0);
  const [dragging, setDragging] = useState(false);
  const pendingFiles = useRef(new Map<string, { sessionId: string; file: File; name: string }>());
  const uploadQueue = useRef<string[]>([]);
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
  const pageComments = usePageComments(selectedId);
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
  const pendingKey = state.pendingApprovals.join(',');
  const userCount = useMemo(() => state.messages.reduce((total, message) => message.role === 'user' ? total + 1 : total, 0), [state.messages]);
  const conversationFeatures = useConversationFeatures(selectedId, pendingKey, userCount);
  const issueReports = useIssueReports(selectedId, issueRevision);
  useEffect(() => { try { localStorage.setItem('my-bot:drafts', JSON.stringify(drafts)); } catch { /* Keep in-memory drafts if storage is unavailable. */ } }, [drafts]);
  useEffect(() => { try { localStorage.setItem(failedSendsKey, JSON.stringify(failedSends)); } catch { /* Keep in-memory failed sends if storage is unavailable. */ } }, [failedSends]);
  useEffect(() => {
    // Only completed uploads survive reloads; in-flight File objects cannot be restored.
    const stored = Object.entries(attachments).flatMap(([sessionId, items]) => items.filter(item => item.status === 'attached').map(item => ({ ...item, sessionId })));
    try { localStorage.setItem(attachmentsKey, JSON.stringify(stored)); } catch { /* Keep in-memory attachments if storage is unavailable. */ }
  }, [attachments]);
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
    stream.onopen = () => { onSessionActivity(); setIssueRevision(value => value + 1); setSkillRevision(value => value + 1); };
    stream.onmessage = message => {
      try {
        const data: unknown = JSON.parse(message.data);
        if (data && typeof data === 'object' && 'event' in data && data.event && typeof data.event === 'object' && 'type' in data.event && ['user', 'status', 'done', 'error', 'queue', 'approval'].includes(String(data.event.type))) onSessionActivity();
      } catch (cause) { setOperationError(errorMessage(cause)); }
    };
    // Only what a topic changes is reloaded: the roster for bots, products and threads; this conversation's issue links; skills.
    stream.addEventListener('feature', event => {
      try {
        const data: unknown = JSON.parse(event.data);
        if (!data || typeof data !== 'object' || !('topic' in data)) return;
        const id = 'sessionId' in data && typeof data.sessionId === 'string' ? data.sessionId : undefined;
        if (data.topic === 'bots' || data.topic === 'product' || data.topic === 'threads') onSessionActivity();
        else if (data.topic === 'issues' && (id === undefined || id === selectedRef.current)) setIssueRevision(value => value + 1);
        else if (data.topic === 'skills') setSkillRevision(value => value + 1);
      } catch { /* Ignore malformed frames. */ }
    });
    return () => stream.close();
  }, [onSessionActivity]);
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
  // Read state moves when the last visible message changes or the turn ends, not on every streamed event.
  const cursorRef = useRef(0);
  cursorRef.current = state.cursor;
  const lastOrder = state.messages.at(-1)?.order ?? 0;
  useEffect(() => {
    if (!selectedId || loading) return;
    const controller = new AbortController();
    const markRead = () => {
      if (document.visibilityState !== 'visible' || !cursorRef.current) return;
      void api(`/api/product/bots/${encodeURIComponent(selectedId)}/read`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eventId: cursorRef.current }), signal: controller.signal }).catch(cause => { if (!controller.signal.aborted) setOperationError(errorMessage(cause)); });
      void desktopBridge?.markRead(selectedId).catch(cause => setOperationError(errorMessage(cause)));
    };
    const timer = window.setTimeout(markRead, 500);
    document.addEventListener('visibilitychange', markRead);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', markRead); };
  }, [selectedId, loading, lastOrder, running]);
  const setup = useSetupStatus(false);
  const environmentBlock = setup.status ? environmentBlocker(setup.status.items) : undefined;
  const environmentReady = Boolean(setup.status && !environmentBlock);
  const authMissing = Boolean(session && readiness && !readiness.configured);
  // The setup notice walks the PC setup and the first sign-in; this covers a ready PC whose selected bot uses the other, signed-out account.
  const botLogin = !healthError && health && environmentReady && authMissing && session ? session.provider : null;
  const sendBlocker = healthError ? `${t('서버 상태 확인 실패', 'Server status unavailable')}: ${healthError}` : !health || !setup.status ? t('실행 환경 확인 중', 'Checking environment.') : environmentBlock ? blockerSummary(environmentBlock) : session && !readiness?.configured ? readiness?.detail || t('선택한 에이전트의 인증이 필요합니다.', 'Authenticate the selected agent.') : '';

  useEffect(() => {
    void refreshSessions();
    void refreshHealth();
    return () => {
      listController.current?.abort();
      healthController.current?.abort();
      window.clearTimeout(refreshTimer.current);
    };
  }, [refreshSessions, refreshHealth]);

  // A check that failed (Docker Desktop still starting after a restart, a slow engine) is not final: re-check until the
  // environment is ready. Otherwise the composer stays blocked by a stale result while bots already run. The next check
  // waits for the previous one: a check can sit behind the browser's per-host connection limit for over 10 s, and a
  // fixed interval would abort it every time (refreshHealth cancels the request in flight).
  // Readiness (`setup.status`) is what unblocks the composer, so each check reads it again together with the health.
  const environmentPending = Boolean(healthError || (health && !environmentReady));
  const reloadSetup = setup.load;
  useEffect(() => {
    if (!environmentPending) return;
    let active = true;
    let timer: number | undefined;
    const next = () => { timer = window.setTimeout(() => { void Promise.allSettled([refreshHealth(), reloadSetup(false)]).then(() => { if (active) next(); }); }, 5000); };
    next();
    return () => { active = false; window.clearTimeout(timer); };
  }, [environmentPending, refreshHealth, reloadSetup]);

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
    // Overlay panes (sidebar drawer, narrow-window detail pane) trap focus; Escape is handled by the escape stack.
    if (!sidebarOpen && !detailOverlay) return;
    const pane = document.querySelector<HTMLElement>(sidebarOpen ? '.sidebar' : '.detail-pane');
    const previousFocus = document.activeElement;
    pane?.querySelector<HTMLElement>('button:not([disabled])')?.focus();
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Tab') {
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
  useEscapeLayer(sidebarOpen, () => setSidebarOpen(false), 'detail');
  useEscapeLayer(detailOverlay, () => setDetailTab(null), 'detail');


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

  async function changeModel(model: string | undefined, effort: Effort | undefined) {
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
        body: JSON.stringify({ model: model ?? null, effort: effort ?? null }), signal: controller.signal,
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
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(item.recipient ? { recipientId: item.recipient, text } : { text, replyTo: item.replyTo?.eventId, mode: item.mode, ...(item.pageComments?.length ? { pageComments: item.pageComments.map(({ pageId, partId, excerpt, text: comment }) => ({ pageId, partId, excerpt, text: comment })) } : {}) }), signal,
    });
  }

  /** A lost response (network error) may still have been accepted; the durable transcript decides, so a resend never duplicates a turn. */
  async function acceptedSince(id: string, item: Outgoing, since: number): Promise<boolean> {
    if (item.recipient) return false;
    const text = promptFor(item).trim();
    // With page comments the server appends their blocks to the text, so only the start is known here.
    const sent = (stored: string) => item.pageComments?.length
      ? stored.startsWith(withPageComments(text, PAGE_COMMENTS_LEAD)) && item.pageComments.every(comment => stored.includes(`→ ${pageCommentText(comment.text)}`))
      : stored === text;
    const detail = await api<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`).catch(() => null);
    return Boolean(detail?.events.some(event => event.type === 'user' && sent(event.text) && Date.parse(event.at) >= since - 2000));
  }

  function afterAccepted(id: string, item: Outgoing, result: { turnId: string; queued: boolean } | null, fromComposer: boolean) {
    if (result && !result.queued && !item.recipient) acceptTurn(id, result.turnId);
    setQueueRevision(value => value + 1);
    setUploadNotice(item.recipient ? t('봇에게 전달했습니다.', 'Handed off to bot.') : result?.queued ? t('추가 지시를 대기열에 넣었습니다.', 'Additional instruction queued.') : result ? '' : t('이미 전달된 메시지입니다.', 'The message had already been delivered.'));
    if (fromComposer) {
      setReply(null); setRecipient(null);
      takePageComments(id, item.pageComments?.map(comment => comment.id) ?? []);
      setDrafts(current => current[id] === item.text ? { ...current, [id]: '' } : current);
      setAttachments(current => ({ ...current, [id]: (current[id] ?? []).filter(entry => !(entry.status === 'attached' && item.attachments.includes(entry.name))) }));
    }
    stickToBottom.current = true;
    setAwayFromBottom(false);
    onSessionActivity();
  }

  async function sendMessage(event?: FormEvent) {
    event?.preventDefault();
    if ((!draft.trim() && !attachedNames.length && (recipient || !pageComments.length)) || submitLock.current || modelLock.current || uploading || loading) return;
    if (!selectedId) { setNewTaskOpen(true); return; }
    if (!session) return;
    if (attachmentsBusy) { setOperationError(t('첨부 파일 업로드 완료 후 전송', 'Wait for attachments to finish uploading.')); return; }
    if (sendBlocker) { setOperationError(sendBlocker); return; }
    // A handoff to another bot carries no page comments; they stay for the next message to this bot.
    const outgoing: Outgoing = { text: draft, attachments: attachedNames, ...(reply ? { replyTo: reply } : {}), ...(recipient ? { recipient } : pageComments.length ? { pageComments } : {}), mode: sendMode };
    if (promptFor(outgoing).length > (recipient ? 20000 : maxPromptLength)) { setOperationError(recipient ? t('봇 전달 메시지는 첨부 목록 포함 20,000자 이내', 'Handoff messages, including the attachment list, must be at most 20,000 characters.') : t('메시지는 첨부 목록 포함 32,000자 이내', 'Messages, including the attachment list, must be at most 32,000 characters.')); return; }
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
      takePageComments(id, outgoing.pageComments?.map(comment => comment.id) ?? []);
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
    for (const comment of item.pageComments ?? []) addPageComment(item.sessionId, comment);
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
        if (selectedRef.current !== entry.sessionId) { updateAttachment(entry.sessionId, itemId, { status: 'failed', error: t('대화가 바뀌어 업로드하지 않음', 'Not uploaded because you switched conversations.') }); continue; }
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
          updateAttachment(entry.sessionId, itemId, { status: 'failed', error: controller.signal.aborted ? t('업로드 중단됨', 'Upload was interrupted.') : errorMessage(cause) });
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
    if (!selectedId || !session) { setOperationError(t('먼저 대화를 선택하거나 새로 만들기', 'Select or create a conversation first.')); return; }
    if (running) { setOperationError(t('실행 중에는 파일을 첨부할 수 없습니다. 실행이 끝나거나 중지한 뒤 첨부하세요.', 'Files cannot be attached while a run is in progress. Attach after it finishes or is stopped.')); return; }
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
    const out: TranscriptEntry[] = [];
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
  const replyTo = useCallback((reference: { eventId: number; text: string }) => { setReply(reference); textArea.current?.focus(); }, []);
  const reportError = useCallback((eventId: number) => { if (selectedId) setIssueTarget({ sessionId: selectedId, eventId }); }, [selectedId]);
  const branchIds = useMemo(() => new Set(threads.map(thread => thread.branchSessionId)), [threads]);
  const rosterBots = useMemo(() => sessions.filter(bot => !branchIds.has(bot.id)), [sessions, branchIds]);
  const selectedBranch = threads.find(thread => thread.branchSessionId === selectedId);
  const sessionFailures = failedSends.filter(item => item.sessionId === selectedId);
  const skillMatch = /^\s*\/([a-z][a-z0-9-]*)(?=\s|$)/.exec(draft);
  const skillReference = skillMatch ? { name: skillMatch[1], known: skills.some(skill => skill.name === skillMatch[1]) } : undefined;
  const canSend = Boolean(draft.trim() || attachedNames.length || (!recipient && pageComments.length)) && !attachmentsBusy;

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
    ] : []),
    ...(running ? [
      { id: 'queue', icon: 'hourglass' as const, label: t('추가 지시: 완료 후 보내기', 'Additional instruction: after current turn'), pressed: sendMode === 'queue', run: () => setSendMode('queue') },
      { id: 'interrupt', icon: 'zap' as const, label: t('추가 지시: 중단하고 새 지시', 'Additional instruction: interrupt'), pressed: sendMode === 'interrupt', run: () => setSendMode('interrupt') },
    ] : []),
  ];

  const accountMenuItems = <div className="account-menu" role="menu" aria-label={t('설정 및 계정', 'Settings and account')}>
    {settingsPages.map(page => <button key={page.id} role="menuitem" onClick={() => { setAccountMenu(false); setSettings({ page: page.id }); }}><Icon name={page.icon} size={16} /><span>{t(page.ko, page.en)}</span>{page.id === 'general' && <kbd>{shortcutKey},</kbd>}</button>)}
    <hr />
    <button role="menuitem" onClick={() => { setAccountMenu(false); setPaletteOpen(true); }}><Icon name="search" size={16} /><span>{t('검색 및 명령', 'Search and commands')}</span><kbd>{shortcutKey}K</kbd></button>
  </div>;

  return <div className={`app-shell${desktopBridge ? ` desktop-app desktop-${desktopBridge.platform}` : ''}${compact ? ' sidebar-compact' : ''}${mobile ? ' mobile' : ''}${detailTab ? ' details-open' : ''}${detailOverlay ? ' details-overlay' : ''}${threadDocked ? ' thread-docked' : ''}`} data-sidebar-animating={sidebarAnimating || undefined} style={{ gridTemplateColumns: `${sidebarColumn}px minmax(0, 1fr) ${threadDocked ? `${THREAD_WIDTH}px ` : ''}${detailTab && !detailOverlay ? `${detailWidth}px` : 'auto'}`, ['--sand-sidebar-width' as string]: `${sidebarColumn}px`, ['--detail-width' as string]: detailTab && !detailOverlay ? `${detailWidth}px` : '0px', ['--detail-inset' as string]: detailTab ? `${detailWidth}px` : '0px' }}>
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
        {sessionsLoading ? <div className="sidebar-empty" role="status"><Icon name="loading" size={16} /><p>{t('불러오는 중', 'Loading')}</p></div> : sessionsError ? <div className="sidebar-error" role="alert"><p>{sessionsError}</p><button className="sand-button" data-variant="ghost" onClick={() => void refreshSessions()}>{t('다시 시도', 'Retry')}</button></div> : rosterBots.length === 0 ? <div className="sidebar-empty"><p>{t('첫 봇 만들기', 'Create your first bot')}</p><button className="sand-button" onClick={() => setNewTaskOpen(true)}><Icon name="plus" size={14} />{t('새 봇', 'New bot')}</button></div> : <BotRoster bots={rosterBots} sections={sections} selectedId={selectedId} compact={compact && !sidebarOpen} onSelect={selectSession} onDetails={id => { selectSession(id); setDetailTab('settings'); }} t={t} locale={locale} />}
      </nav>
      <footer className="sidebar-footer">
        <ResultsFolderButton t={t} />
        <button className="sidebar-footer-row" onClick={() => { setSidebarOpen(false); setPlugins({}); }} aria-label={`${t('플러그인', 'Plugins')} ${pluginCount}`} title={t('플러그인', 'Plugins')}><span className="footer-icon"><Icon name="plug" size={16} /></span><span className="footer-label">{t('플러그인', 'Plugins')}</span>{pluginCount > 0 && <span className="footer-count">{pluginCount}</span>}</button>
        <div className="account-anchor">
          <button className="sidebar-footer-row" aria-haspopup="menu" aria-expanded={accountMenu} onClick={() => setAccountMenu(value => !value)} title={t('설정', 'Settings')}><span className="footer-icon account-avatar"><Icon name="settings-gear" size={16} /></span><span className="footer-label">{t('설정', 'Settings')}</span>{conversationFeatures.approvals.length > 0 && <span className="footer-count attention" title={t('승인 대기', 'Pending approvals')}>{conversationFeatures.approvals.length}</span>}</button>
          {accountMenu && accountMenuItems}
        </div>
      </footer>
      {!mobile && !sidebarOpen && <div className="sidebar-resize" role="separator" aria-orientation="vertical" aria-label={t('사이드바 너비 조절', 'Resize sidebar')} onPointerDown={resizeSidebar} onDoubleClick={() => { setCollapsed(false); setSidebarWidth(sidebar.default); }} />}
    </aside>

    <main className="main-pane" onDragEnter={event => { if (hasFiles(event)) { event.preventDefault(); setDragging(true); } }} onDragOver={event => { if (hasFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = session ? 'copy' : 'none'; } }} onDragLeave={event => { if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false); }} onDrop={dropFiles}>
      {dragging && <div className="drop-overlay" aria-hidden="true"><Icon name="upload" size={24} /><p>{session ? running ? t('실행 중에는 파일을 첨부할 수 없습니다', 'Files cannot be attached while a run is in progress.') : t('여기에 놓으면 다음 메시지에 첨부됩니다 · 파일당 최대 20 MB', 'Drop to attach to the next message · up to 20 MB each') : t('먼저 대화를 선택하거나 새로 만들기', 'Select or create a conversation first.')}</p></div>}
      <header className="chat-header">
        {mobile && <button className="sand-icon-button" aria-label={t('봇 목록 열기', 'Open bots')} aria-expanded={sidebarOpen} onClick={() => { setSidebarOpen(true); setDetailTab(null); }}><Icon name="layout-sidebar-left" size={16} /></button>}
        {currentBot ? <button className="chat-title" onClick={() => toggleDetail('overview')} aria-expanded={detailTab === 'overview'} aria-label={`${botName}: ${t('봇 정보', 'Bot details')}`}><BotAvatar profile={summary?.profile} id={currentBot.id} title={currentBot.title} size={24} decorative /><span>{botName}</span></button> : <span className="chat-title"><MyBotIcon size={22} /><span>My-bot</span></span>}
        {currentBot && <div className="chat-model" title={session?.resolvedModel ? `SDK: ${session.resolvedModel}` : undefined}><ModelPicker key={currentBot.id} provider={currentBot.provider} model={currentBot.model} effort={currentBot.effort} disabled={!session || running || sending || uploading || loading || changingModel} onChange={(model, effort) => void changeModel(model, effort)} /></div>}
        {summary?.profile.inbox && currentBot && <InboxProviderSwitch provider={currentBot.provider} disabled={!session || running || sending || changingModel} onDone={() => { reload(); void refreshSessions(); }} onError={setOperationError} />}
        <div className="chat-header-actions">
          <SetupNotice setup={setup} serverError={healthError} botLogin={botLogin} openSignal={setupSignal} onDetails={() => setSettings({ page: 'setup' })} onAccounts={openAccounts} onRetry={() => void refreshHealth()} onSettled={() => void refreshHealth()} t={t} />
          <UpdateIndicator />
          {desktopBridge && selectedId && <button className="sand-icon-button" aria-label={desktopState?.sessionId === selectedId ? t('바탕화면에서 제거', 'Remove from desktop') : t('바탕화면에 띄우기', 'Float on desktop')} title={desktopState?.sessionId === selectedId ? t('바탕화면에서 제거', 'Remove from desktop') : t('바탕화면에 띄우기', 'Float on desktop')} aria-pressed={desktopState?.sessionId === selectedId} disabled={desktopBusy} onClick={() => void toggleDesktopMount()}><Icon name="app-window" size={16} /></button>}
          {/* The open detail pane carries its own header actions (settings, close), as in Grok Bot. */}
          {!detailTab && selectedId && <button className="sand-icon-button" aria-label={t('컴퓨터', 'Computer')} title={t('컴퓨터', 'Computer')} onClick={() => toggleDetail('computer')}><Icon name="display" size={16} /></button>}
          {!detailTab && <button className="sand-icon-button" aria-label={t('정보 패널 열기', 'Open details')} title={t('정보 패널 열기', 'Open details')} aria-expanded={false} onClick={() => setDetailTab('overview')}><Icon name="layout-sidebar-right" size={16} /></button>}
        </div>
      </header>
      <div className="chat-banners">
        {summary?.profile.inbox && <InboxMailNotice t={t} onOpen={page => setPlugins({ page })} />}
        {selectedId && connection === 'reconnecting' && <div className="connection-banner" role="status"><Icon name="loading" size={14} />{t('실시간 연결 복구 중', 'Restoring live connection.')}</div>}
        {selectedId && <SecretRequestCards key={selectedId} sessionId={selectedId} t={t} />}
        {selectedBranch && <div className="thread-banner"><Icon name="chat-bubbles" size={14} /><span>{t('스레드 대화 · 원본의 파일·외부 작업은 복제되지 않음', 'This is a thread. Files and external effects of the original conversation were not copied.')}</span><button className="text-button" onClick={() => { selectSession(selectedBranch.parentSessionId); setJumpEvent(selectedBranch.rootEventId); }}><Icon name="arrow-left" size={12} />{t('원본 대화로', 'Back to original')}</button></div>}
      </div>
      <div className="chat-scroll" ref={chatScroll} onScroll={() => { const element = chatScroll.current; if (element) { const away = element.scrollHeight - element.scrollTop - element.clientHeight > 110; stickToBottom.current = !away; setAwayFromBottom(away); } }}>
        {loading && selectedId ? <div className="chat-loading" role="status"><Icon name="loading" size={20} /><p>{t('대화 불러오는 중', 'Loading conversation.')}</p></div> : sessionError && selectedId ? <div className="chat-load-error" role="alert"><Icon name="error" size={24} /><h2>{t('대화를 불러오지 못함', 'Could not load conversation')}</h2><p>{sessionError}</p><button className="sand-button" onClick={reload}>{t('다시 불러오기', 'Reload')}</button></div> : <>
          {transcript.length === 0 && <section className="empty-stage" aria-labelledby="welcome-title">
            {currentBot ? <BotAvatar profile={summary?.profile} id={currentBot.id} title={currentBot.title} size={64} decorative /> : <MyBotIcon className="welcome-mark" size={56} />}
            <h1 id="welcome-title" className="sand-h2">{currentBot ? botName : t('무엇을 시작합니까?', 'What shall we work on?')}</h1>
            <p className="welcome-description">{currentBot ? t(`${providerName} 봇 · 대화와 작업 파일은 이곳에 남음`, `A ${providerName} bot. Conversation and files stay here.`) : t('Claude 또는 Codex 봇 만들기 → 작업 시작', 'Create a Claude or Codex bot and start your own work.')}</p>
            <div className="prompt-suggestions">
              {([{ icon: 'mail', label: t('메일 요청 처리', 'Handle a mail request'), prompt: t('최근 두레이 메일 중 처리할 요청을 골라서 /mail 순서대로 결과물과 회신 초안까지 만들어 주세요. 보내기 전에는 확인을 받아 주세요.', 'Pick a request from my recent Dooray mail and follow /mail through to the deliverable and a reply draft. Ask before sending.') }, { icon: 'file', label: t('양식 채우기', 'Fill a form'), prompt: t('양식 파일을 첨부할게요. /form 으로 구조를 먼저 파악하고, 무엇을 채울지 확인받은 뒤 작성본을 만들어 주세요.', 'I will attach a form. Use /form to read its structure first, confirm what to fill in, then make the filled copy.') }, { icon: 'pencil', label: t('보고서 쓰기', 'Write a report'), prompt: t('/report 로 보고서를 쓰고 싶어요. 주제와 독자를 먼저 물어보고, 개요를 확인받은 뒤 한글 문서로 작성해 주세요.', 'I want a report with /report. Ask about the topic and audience first, confirm an outline, then write it as a Hangul document.') }] as const).map(({ icon, label, prompt }) => <button key={label} className="prompt-suggestion" disabled={running || sending || changingModel} onClick={() => { setDraft(prompt.replaceAll('\\n', '\n')); textArea.current?.focus(); }}><Icon name={icon} size={14} /><span>{label}</span></button>)}
            </div>
            {!selectedId && <button className="sand-button" data-variant="primary" onClick={() => setNewTaskOpen(true)}><Icon name="plus" size={14} />{t('새 봇 만들기', 'Create a bot')}</button>}
          </section>}
          {transcript.length > 0 && currentBot && <BotPresence profile={summary?.profile} id={currentBot.id} title={currentBot.title} name={botName} mood={presenceMood}
            status={presenceMood === 'tool' ? activeTool && hiddenTool(activeTool) ? t('쓸 도구 찾는 중', 'Finding the right tool') : t(`${activeTool?.name ?? ''} 사용 중`, `Using ${activeTool?.name ?? ''}`) : presenceMood === 'writing' ? t('답변 쓰는 중', 'Writing') : presenceMood === 'thinking' ? t('생각하는 중', 'Thinking') : presenceMood === 'failed' ? t('실패', 'Failed') : t('대기 중', 'Idle')} />}
          <div className="message-list">
            <Transcript entries={displayTranscript} routineSteps={routineSteps} turnStatuses={state.turnStatuses} activeTurnId={running ? session?.activeTurnId : undefined} streamingKey={streamingKey} sessionId={selectedId} threadable={Boolean(session)} botName={botName} providerName={providerName} annotations={conversationFeatures.annotations} threads={threads} issueReports={issueReports.reports} locale={locale} t={t} onArtifact={openArtifact} onReply={replyTo} onThread={openThread} onReport={reportError} />
            {selectedId && <InlineApprovals key={selectedId} sessionId={selectedId} requests={conversationFeatures.approvals} botName={conversationFeatures.approvalContext.botName} autoReview={conversationFeatures.approvalContext.autoReview} onChange={conversationFeatures.refresh} t={t} />}
            {selectedId && <ConnectorChatCards key={`connectors:${selectedId}`} sessionId={selectedId} />}
            {selectedId && <InitiativeCards key={`initiative:${selectedId}`} sessionId={selectedId} onOpen={openTarget} t={t} />}
            <FailedSendCards items={sessionFailures} busy={resending} recipientLabel={id => sessions.find(item => item.id === id)?.profile.label || sessions.find(item => item.id === id)?.title || id} onResend={item => void resendFailed(item)} onEdit={editFailed} onDelete={id => setFailedSends(current => current.filter(item => item.id !== id))} t={t} locale={locale} />
            {running && <div className="turn-status running" role="status"><span className="typing-dots" aria-hidden="true"><i /><i /><i /></span><span>{stopping ? t('중지 중', 'Stopping execution') : state.statusMessage || t('응답 중', 'Responding')}</span></div>}
            {session && !running && (session.status === 'failed' || session.status === 'cancelled') && <div className={`turn-status ${session.status}`} role="status"><Icon name={session.status === 'failed' ? 'error' : 'stop'} size={14} /><span>{statusLabels[session.status]}{state.statusMessage && !state.messages.some(message => message.role === 'error' && message.text === state.statusMessage) ? ` · ${state.statusMessage}` : ''}</span></div>}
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
          {selectedId && <PageCommentChips sessionId={selectedId} items={pageComments} t={t} />}
          <AttachmentChips items={sessionAttachments} sessionId={selectedId ?? undefined} onRemove={removeAttachment} onRetry={retryAttachment} t={t} />
          {operationError && <div className="notice danger composer-notice" role="alert"><Icon name="error" size={14} /><p>{operationError}</p><button className="sand-icon-button" aria-label={t('오류 메시지 닫기', 'Dismiss error')} onClick={() => setOperationError('')}><Icon name="close" size={14} /></button></div>}
          {uploadNotice && <div className="upload-notice" role="status"><Icon name="check" size={14} /><span>{uploadNotice}</span><button className="sand-icon-button" aria-label={t('알림 닫기', 'Dismiss notice')} onClick={() => setUploadNotice('')}><Icon name="close" size={14} /></button></div>}
          {selectedId && sendBlocker && health && <button className="composer-blocker" onClick={() => { if (botLogin) { openAccounts(botLogin); return; } void refreshHealth(); setSetupSignal(signal => signal + 1); }}><Icon name={botLogin ? 'key' : 'warning'} size={14} />{botLogin ? t(`${botLogin === 'claude' ? 'Claude' : 'Codex'} 로그인 필요`, `Sign in to ${botLogin === 'claude' ? 'Claude' : 'Codex'}`) : healthError ? t('서버 상태 확인 필요', 'Server check needed') : t('실행 환경 준비 필요', 'Environment setup needed')}</button>}
          <form className={`composer${running ? ' is-running' : ''}${formatBar ? ' has-format' : ''}`} onSubmit={event => void sendMessage(event)}>
            <label className="sr-only" htmlFor="composer">{t('에이전트에게 보낼 메시지', 'Message to agent')}</label>
            {selectedId && <ComposerPickers sessionId={selectedId} bots={rosterBots} draft={draft} revision={skillRevision} open={picker} onOpenChange={setPicker} onDraft={setDraft} onRecipient={setRecipient} onSkills={setSkills} t={t} />}
            {formatBar && <FormatToolbar disabled={composerDisabled} onFormat={format} t={t} />}
            <div className="composer-row">
              <div className="composer-plus-anchor">
                <button type="button" className="composer-plus" aria-label={t('첨부 및 도구', 'Attach and tools')} title={t('첨부 및 도구', 'Attach and tools')} aria-haspopup="menu" aria-expanded={plusMenu} onClick={() => setPlusMenu(value => !value)}><Icon name={uploading ? 'loading' : 'plus'} size={14} /></button>
                {plusMenu && <div className="composer-plus-menu" role="menu" aria-label={t('첨부 및 도구', 'Attach and tools')}>
                  {plusItems.map(item => <button key={item.id} type="button" role={item.pressed === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={item.pressed} disabled={item.disabled} onClick={() => { setPlusMenu(false); item.run(); }}><Icon name={item.icon} size={16} /><span>{item.label}</span>{item.pressed && <Icon name="check" size={14} className="menu-check" />}</button>)}
                  <p className="composer-shortcuts">Enter {t('전송', 'send')} · Shift+Enter {t('줄바꿈', 'new line')} · {shortcutKey}Enter {t('항상 전송', 'always send')}</p>
                </div>}
              </div>
              <textarea id="composer" className="composer-textarea" ref={textArea} placeholder={running ? t('추가 지시 입력', 'Send an additional instruction') : selectedId ? t(`${botName}에게 메시지 보내기`, `Message ${botName}`) : t('작업 내용 입력', 'What would you like to work on?')} value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={composerKeyDown} onPaste={pasteFiles} onFocus={() => { composerFocusWanted.current = true; }} onBlur={event => { if (event.relatedTarget) composerFocusWanted.current = false; }} rows={1} maxLength={maxPromptLength} spellCheck={spellCheck} disabled={composerDisabled} readOnly={sending} aria-busy={sending} />
              <div className="composer-submit">
                {draft.length > 30000 && <span className="char-count near-limit">{draft.length.toLocaleString(locale)} / 32,000</span>}
                {!health && !healthError && selectedId && <span className="composer-checking" role="status" title={t('실행 환경 확인 중', 'Checking environment')}><Icon name="loading" size={14} /></span>}
                {running && <button className="composer-round stop-button" type="button" onClick={() => void stopRun()} disabled={stopping} aria-label={t('현재 실행 및 대기열 중지', 'Stop current turn and queue')} title={t('현재 실행 및 대기열 중지', 'Stop current turn and queue')}><Icon name={stopping ? 'loading' : 'stop'} size={14} filled /></button>}
                <button className="composer-round send-button" type="submit" disabled={!canSend || sending || uploading || changingModel || Boolean(selectedId && (!session || loading))} aria-label={running ? t('추가 지시 보내기', 'Send additional instruction') : t('메시지 보내기', 'Send message')} title={running ? t('추가 지시 보내기', 'Send additional instruction') : t('메시지 보내기', 'Send message')}><Icon name={sending ? 'loading' : 'arrow-up'} size={16} /></button>
              </div>
            </div>
          </form>
          <input className="sr-only" type="file" multiple tabIndex={-1} ref={fileInput} onChange={pickFiles} aria-label={t('업로드할 파일 선택', 'Choose files to upload')} disabled={!session || running || sending} />
        </div>
      </div>
    </main>

    {detailTab && <aside className={`detail-pane${detailOverlay ? ' overlay' : ''}`} aria-label={t('봇 정보', 'Bot details')} style={{ width: detailWidth }}>
      {!detailOverlay && <div className="detail-resize" role="separator" aria-orientation="vertical" aria-label={t('정보 패널 너비 조절', 'Resize details')} onPointerDown={resizeDetail} onDoubleClick={() => setDetailWidth(detail.default)} />}
      <Suspense fallback={null}><BotDetailPane sessionId={selectedId} tab={detailTab} onTab={setDetailTab} onClose={() => setDetailTab(null)} state={state} onChange={() => { void refreshSessions(); reload(); }} onArtifact={openArtifact} t={t} /></Suspense>
    </aside>}
    {threadTarget && selectedId && currentBot && <ThreadPane key={threadTarget.kind === 'open' ? threadTarget.thread.id : `new:${threadTarget.rootEventId}`} parentId={selectedId} parentTitle={botName} provider={currentBot.provider} target={threadTarget} sendBlocker={sendBlocker} spellCheck={spellCheck} onCreated={thread => { setThreads(current => [...current, thread]); setThreadTarget({ kind: 'open', thread }); void refreshSessions(); }} onBack={rootEventId => { setThreadTarget(null); setJumpEvent(rootEventId); }} onClose={() => setThreadTarget(null)} onOpenFull={id => selectSession(id)} onArtifact={openArtifactIn} t={t} locale={locale} />}
    {(plugins || settings) && <Suspense fallback={null}>
      {plugins && <PluginsDialog initialPage={plugins.page} sessionId={selectedId} onClose={() => setPlugins(null)} onBotCreated={botCreated} t={t} />}
      {settings && <SettingsDialog initialPage={settings.page} sessionId={selectedId} bots={sessions} health={health} setup={setup} onAccounts={() => openAccounts()} onOpen={openTarget} onClose={() => setSettings(null)} t={t} />}
    </Suspense>}
    {paletteOpen && <CommandPalette bots={sessions} onSelect={(id, eventId) => { selectSession(id); setJumpEvent(eventId); }} onOpen={openTarget} onNew={() => setNewTaskOpen(true)} onAccounts={() => openAccounts()} onToggleSidebar={toggleSidebar} onArtifact={openArtifactIn} onClose={() => setPaletteOpen(false)} t={t} />}
    {artifact && <div className="artifact-drawer"><Suspense fallback={null}><ArtifactPanel key={`${artifact.sessionId}\u0000${artifact.path}`} sessionId={artifact.sessionId} path={artifact.path} leaveGuard={artifactGuard} onClose={closeArtifact} /></Suspense></div>}
    {issueTarget && <IssueDialog key={issueTarget.eventId} sessionId={issueTarget.sessionId} source={{ kind: 'error', eventId: issueTarget.eventId }} onClose={() => setIssueTarget(null)} onReported={report => { issueReports.add(report); setIssueTarget(null); }} t={t} />}
    {newTaskOpen && <NewSessionDialog health={health} onClose={() => setNewTaskOpen(false)} onCreated={createdSession} t={t} />}
    {setupOpen && <SetupDialog focus={setupProvider ?? undefined} health={health} setup={setup.status} loading={healthLoading} error={healthError} onRefresh={() => void refreshHealth()} onReadiness={() => { setSetupOpen(false); setSettings({ page: 'setup' }); }} onClose={() => setSetupOpen(false)} t={t} />}
    <TemplateImportConfirm onCreated={botCreated} />
    <WebAuthnConsent />
  </div>;
}
