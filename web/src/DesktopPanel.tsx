import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, KeyboardEvent, PointerEvent } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { desktopPanelMetrics, type DesktopCapture, type DesktopState, type DesktopSurface } from '../../shared/desktop';
import type { BotProfile, ProductBot } from '../../shared/product';
import type { Health, SessionStatus } from '../../shared/types';
import { InlineApprovalCard, type ApprovalRequest } from './ApprovalPanel';
import { BotAvatar } from './BotAvatar';
import { useSetupStatus } from './SetupPanel';
import { blockerSummary, environmentBlocker } from '../../shared/setup';
import { Icon } from './Icon';
import InlineTool, { hiddenTool } from './InlineTool';
import MessageAttachments from './MessageAttachments';
import MessageMarkdown from './MessageMarkdown';
import { splitAttachments, withAttachments } from '../../shared/attachments';
import type { ChatMessage, ToolActivity } from './session-state';
import { useShellPreferences, type Translate } from './shell-locale';
import { api, errorMessage, useSession } from './use-session';

const initialState: DesktopState = { sessionId: null, surface: 'none', composerSide: 'right', menuSide: 'above', maxContentWidth: 0, maxContentHeight: 0, unread: 0 };
const noActivity = () => {};
/** Wanted surface widths; main clamps them to the room beside the orb (or on the quick bar's screen). */
const surfaceWidth: Record<DesktopSurface, number> = { none: 0, preview: 272, menu: 288, companion: 400, quickbar: 640 };
const companionHeight = 560;
/** The companion shows the most recent messages; the full conversation is one click away. */
const transcriptLimit = 20;
type Mode = 'orb' | 'companion' | 'quickbar';
type Entry = { kind: 'message'; key: string; message: ChatMessage } | { kind: 'tools'; key: string; tools: ToolActivity[] };
interface Approvals { requests: ApprovalRequest[]; botName?: string; autoReview?: boolean }

function CaptureGlyph() {
  return <svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true"><path d="M3.5 7.5V6a2 2 0 0 1 2-2H7m6 0h1.5a2 2 0 0 1 2 2v1.5m0 5V14a2 2 0 0 1-2 2H13m-6 0H5.5a2 2 0 0 1-2-2v-1.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /><circle cx="10" cy="10" r="2.2" stroke="currentColor" strokeWidth="1.6" /></svg>;
}

/** The mascot bear of the app icon (web/public/my-bot.svg), in its 240-unit grid: body silhouette and two eye capsules tilted 10°. */
const bearBody = 'M60 70 C60 44 92 40 100 62 C112 58 128 58 140 62 C148 40 180 44 180 70 C204 88 212 112 212 140 C212 192 176 216 120 216 C64 216 28 192 28 140 C28 112 36 88 60 70 Z';
const bearEyes = [[101, 134], [139, 134]] as const;
const bearView = { x: 24, y: 32, size: 192 };
/** The silhouette with eye holes in orb pixels: CSS clip-path cannot scale a path, so it is precomputed for the orb size. */
const bearClip = (() => {
  const scale = desktopPanelMetrics.orb / bearView.size;
  const point = (x: number, y: number) => `${((x - bearView.x) * scale).toFixed(2)} ${((y - bearView.y) * scale).toFixed(2)}`;
  const body = bearBody.replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (_, x: string, y: string) => point(Number(x), Number(y)));
  const angle = 10 * Math.PI / 180, radius = (8 * scale).toFixed(2);
  const eyes = bearEyes.map(([cx, cy]) => {
    const at = (dx: number, dy: number) => point(cx + dx * Math.cos(angle) - dy * Math.sin(angle), cy + dx * Math.sin(angle) + dy * Math.cos(angle));
    return `M${at(-8, -9)} L${at(-8, 9)} A${radius} ${radius} 0 0 0 ${at(8, 9)} L${at(8, -9)} A${radius} ${radius} 0 0 0 ${at(-8, -9)} Z`;
  }).join(' ');
  return `path(evenodd, '${body} ${eyes}')`;
})();

/** Graphite glass bear: gradient body with inner shading, cool caustic and rim hairline; dark glass eyes with a glint. */
function Bear() {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const box = { x: bearView.x, y: bearView.y, width: bearView.size, height: bearView.size };
  return <svg className="dp-bear" viewBox={`${bearView.x} ${bearView.y} ${bearView.size} ${bearView.size}`} aria-hidden="true">
    <defs>
      <linearGradient id={`${id}fill`} x1="0" y1="0" x2="0" y2="1"><stop stopColor="#7A8090" /><stop offset="1" stopColor="#262930" /></linearGradient>
      <radialGradient id={`${id}light`} cx=".38" cy=".4" r=".5"><stop stopColor="#fff" stopOpacity=".2" /><stop offset="1" stopColor="#fff" stopOpacity="0" /></radialGradient>
      <radialGradient id={`${id}shade`} cx=".5" cy="1.04" r=".6"><stop stopColor="#000" stopOpacity=".42" /><stop offset="1" stopColor="#000" stopOpacity="0" /></radialGradient>
      <radialGradient id={`${id}caustic`} cx=".6" cy=".96" r=".32"><stop stopColor="#8fb4ff" stopOpacity=".45" /><stop offset="1" stopColor="#8fb4ff" stopOpacity="0" /></radialGradient>
      <linearGradient id={`${id}rim`} x1="0" y1="0" x2="0" y2="1"><stop stopColor="#fff" stopOpacity=".45" /><stop offset=".55" stopColor="#fff" stopOpacity=".08" /><stop offset="1" stopColor="#fff" stopOpacity=".2" /></linearGradient>
      <clipPath id={`${id}clip`}><path d={bearBody} /></clipPath>
      <linearGradient id={`${id}eye`} x1="0" y1="0" x2="0" y2="1"><stop stopColor="#05060a" /><stop offset="1" stopColor="#1d2129" /></linearGradient>
    </defs>
    <g>
      <path className="dp-bear-hit" d={bearBody} fill={`url(#${id}fill)`} />
      <g clipPath={`url(#${id}clip)`}>
        <rect {...box} fill={`url(#${id}light)`} /><rect {...box} fill={`url(#${id}shade)`} /><rect {...box} fill={`url(#${id}caustic)`} />
        {/* Inner edge darkening, two bands for a soft falloff: the volume of thick glass. */}
        <path d={bearBody} fill="none" stroke="#000" strokeOpacity=".14" strokeWidth="16" /><path d={bearBody} fill="none" stroke="#000" strokeOpacity=".12" strokeWidth="6" />
      </g>
    </g>
    {bearEyes.map(([cx, cy]) => <g key={cx} transform={`rotate(10 ${cx} ${cy})`}>
      <rect x={cx - 8} y={cy - 17} width="16" height="34" rx="8" fill={`url(#${id}eye)`} stroke="#fff" strokeOpacity=".14" strokeWidth="1.5" />
      <rect x={cx - 4.5} y={cy - 13} width="5" height="10" rx="2.5" fill="#fff" opacity=".8" />
    </g>)}
    <path d={bearBody} fill="none" stroke={`url(#${id}rim)`} strokeWidth="4" />
  </svg>;
}

/** Consecutive tool calls between messages as one chip (ChatGPT "Thinking" / Claude tool chips); opening it lists each call. */
function ToolChip({ tools, turnStatuses, activeTurnId, sessionId, locale, t }: { tools: ToolActivity[]; turnStatuses: Record<string, SessionStatus>; activeTurnId?: string; sessionId: string; locale: string; t: Translate }) {
  const current = tools.findLast(tool => tool.status === 'running' && tool.turnId === activeTurnId && turnStatuses[tool.turnId] === 'running');
  const names = [...new Set(tools.map(tool => tool.name))];
  const trail = current ? current.name : names.length > 2 ? t(`${names.slice(0, 2).join(', ')} 외 ${names.length - 2}개`, `${names.slice(0, 2).join(', ')} +${names.length - 2}`) : names.join(', ');
  return <details className={`dp-tools${current ? ' is-running' : ''}`}>
    <summary>
      <Icon name={current ? 'loading' : 'wrench'} size={13} />
      <span className="dp-tools-label">{current ? t(`작업 중 · 도구 ${tools.length}개`, `Working · ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`) : t(`도구 ${tools.length}개 사용`, `Used ${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}`)}</span>
      <span className="dp-tools-trail">{trail}</span>
      <Icon name="chevron-down" size={13} className="dp-tools-chevron" />
    </summary>
    <div className="dp-tools-list">{tools.map(tool => <InlineTool key={tool.key} tool={tool} turnStatus={turnStatuses[tool.turnId]} activeTurnId={activeTurnId} t={t} locale={locale} sessionId={sessionId} />)}</div>
  </details>;
}

export default function DesktopPanel() {
  const { t, locale, spellCheck } = useShellPreferences();
  const bridge = window.agentDeskDesktop;
  const [native, setNative] = useState(initialState);
  const [bridgeError, setBridgeError] = useState('');
  const [mode, setMode] = useState<Mode>('orb');
  const [preview, setPreview] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [pinned, setPinned] = useState(() => { try { return localStorage.getItem('my-bot:quick-pinned') === 'true'; } catch { return false; } });
  const [profile, setProfile] = useState<BotProfile | null>(null);
  const [bots, setBots] = useState<ProductBot[]>([]);
  const [listError, setListError] = useState('');
  const [listLoading, setListLoading] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [healthError, setHealthError] = useState('');
  const [approvals, setApprovals] = useState<Approvals>({ requests: [] });
  const [approvalRevision, setApprovalRevision] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    try { const saved: unknown = JSON.parse(localStorage.getItem('my-bot:quick-drafts') || '{}'); return saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) : {}; } catch { return {}; }
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [dragging, setDragging] = useState(false);
  const [fileOver, setFileOver] = useState(false);
  // Accepted screen captures wait here, per mounted bot, until the user sends or removes them; they are never persisted.
  const [captures, setCaptures] = useState<Record<string, DesktopCapture[]>>({});
  const [capturing, setCapturing] = useState(false);
  const [permissionHelp, setPermissionHelp] = useState(false);
  const uploadedCaptures = useRef(new Set<string>());
  const field = useRef<HTMLTextAreaElement>(null);
  const quickField = useRef<HTMLTextAreaElement>(null);
  const orb = useRef<HTMLButtonElement>(null);
  const orbBody = useRef<HTMLSpanElement>(null);
  const tiltFrame = useRef(0);
  const tiltPoint = useRef({ x: 0, y: 0 });
  const switchButton = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const switcher = useRef<HTMLDivElement>(null);
  const surfaceElement = useRef<HTMLElement | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToEnd = useRef(true);
  const input = useRef<HTMLInputElement>(null);
  const picking = useRef(false);
  const hoverTimer = useRef<number | undefined>(undefined);
  const hideTimer = useRef<number | undefined>(undefined);
  const interactive = useRef<boolean | null>(null);
  const pointerOver = useRef(false);
  const interactionLock = useRef(false);
  const drag = useRef<{ pointerId: number; x: number; y: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const versions = useRef<Record<string, number>>({});
  const operationLocks = useRef(new Set<string>());
  const { state, loading, error: sessionError, connection, acceptTurn } = useSession(bridge ? native.sessionId : null, noActivity);
  const session = state.session;
  const providerName = session?.provider === 'claude' ? 'Claude' : 'Codex';
  const modelName = session?.resolvedModel || session?.model || t('기본 모델', 'Default model');
  const modelLabel = session ? `${providerName} · ${modelName}` : 'My-bot';
  const id = native.sessionId;
  const name = profile?.label || session?.title || 'My-bot';
  const currentId = useRef(id);
  currentId.current = id;
  const draft = id ? drafts[id] || '' : '';
  const pendingCaptures = id ? captures[id] || [] : [];
  const hasDraft = Boolean(draft.trim()) || pendingCaptures.length > 0;
  const running = session?.status === 'running';
  const currentBusy = id ? busy[id] : undefined;
  const approvalKey = state.pendingApprovals.join(',');
  const unread = native.unread;
  const readiness = health?.providers.find(provider => provider.id === session?.provider);
  const { status: setupStatus } = useSetupStatus(false);
  const environmentBlock = setupStatus ? environmentBlocker(setupStatus.items) : undefined;
  const blocker = healthError ? `${t('서버에 연결할 수 없습니다', 'Cannot connect to server')}: ${healthError}` : !health || !setupStatus ? t('실행 환경 확인 중…', 'Checking environment…') : environmentBlock ? blockerSummary(environmentBlock) : session && !readiness?.configured ? readiness?.detail || t('메인 창에서 계정을 연결하세요.', 'Connect your account in the main window.') : '';
  const latestError = state.messages.findLast(message => message.role === 'error');
  const currentTurnId = session?.activeTurnId || state.messages.findLast(message => message.role === 'user')?.turnId;
  const latestAnswer = state.messages.findLast(message => message.role === 'assistant' && message.turnId === currentTurnId && message.text.trim());
  const inlineError = bridgeError || (id ? errors[id] : '') || sessionError || (health || healthError ? blocker : '') || (session?.status === 'failed' ? latestError?.text : '');
  const notice = id ? notices[id] : '';
  const status = loading ? t('대화 불러오는 중…', 'Loading conversation…') : sessionError || blocker || (running ? state.statusMessage || t('응답을 준비하고 있습니다…', 'Preparing a response…') : connection === 'reconnecting' ? t('대화에 다시 연결하는 중…', 'Reconnecting…') : session ? t('무엇을 도와드릴까요?', 'How can I help?') : t('메인 창에서 대화를 바탕화면에 고정하세요.', 'Pin a conversation to the desktop from the main window.'));
  const replyText = inlineError || latestAnswer?.text || (session?.status === 'cancelled' ? t('실행을 중지했습니다. 이어서 대화할 수 있습니다.', 'Execution stopped. You can continue the conversation.') : status);
  // Clicking elsewhere folds the companion away unless it is pinned or holds work in progress (draft, upload, capture, file picker).
  const canCollapseOnBlur = useRef(false);
  canCollapseOnBlur.current = !pinned && !currentBusy && !hasDraft && !capturing && !picking.current;
  const showPreview = preview && mode === 'orb' && !menuOpen && !dragging && !fileOver;
  const surface: DesktopSurface = dragging ? 'none' : mode === 'companion' ? 'companion' : mode === 'quickbar' ? 'quickbar' : menuOpen ? 'menu' : showPreview ? 'preview' : 'none';
  const settled = native.surface === surface;
  useEffect(() => { try { localStorage.setItem('my-bot:quick-drafts', JSON.stringify(drafts)); } catch { /* Keep in-memory drafts if storage is unavailable. */ } }, [drafts]);
  useEffect(() => { try { localStorage.setItem('my-bot:quick-pinned', String(pinned)); } catch { /* Pinning still applies for this session. */ } }, [pinned]);

  const updateInteractive = useCallback(() => {
    if (!bridge) return;
    const next = pointerOver.current || interactionLock.current;
    if (interactive.current === next) return;
    interactive.current = next;
    void bridge.setInteractive(next).catch(cause => setBridgeError(errorMessage(cause)));
  }, [bridge]);

  useEffect(() => {
    document.documentElement.classList.add('desktop-body');
    document.body.classList.add('desktop-body');
    return () => {
      document.documentElement.classList.remove('desktop-body');
      document.body.classList.remove('desktop-body');
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    let received = false;
    const unsubscribe = bridge.onState(value => { received = true; setNative(value); });
    void bridge.readState().then(value => { if (live && !received) setNative(value); }).catch(cause => { if (live) setBridgeError(errorMessage(cause)); });
    const track = (event: globalThis.PointerEvent) => {
      pointerOver.current = event.target instanceof Element && Boolean(event.target.closest('[data-desktop-hit]'));
      updateInteractive();
    };
    const leave = () => { pointerOver.current = false; updateInteractive(); };
    const focus = () => queueMicrotask(updateInteractive);
    const press = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Element && event.target.closest('[data-desktop-hit]')) {
        interactionLock.current = true;
        pointerOver.current = true;
        updateInteractive();
      }
    };
    const release = (event: globalThis.PointerEvent) => {
      interactionLock.current = false;
      const target = document.elementFromPoint(event.clientX, event.clientY);
      pointerOver.current = Boolean(target?.closest('[data-desktop-hit]'));
      updateInteractive();
    };
    const windowFocus = () => { picking.current = false; };
    const blur = () => {
      setMenuOpen(false);
      setSwitcherOpen(false);
      setPreview(false);
      // Like Spotlight, the quick bar closes when focus leaves; the companion stays while pinned or holding work in progress.
      setMode(current => current === 'quickbar' || (current === 'companion' && canCollapseOnBlur.current) ? 'orb' : current);
      pointerOver.current = false;
      interactionLock.current = false;
      if (drag.current?.moved) void bridge.endMove().catch(() => {});
      drag.current = null;
      setDragging(false);
      updateInteractive();
    };
    document.addEventListener('pointermove', track);
    document.addEventListener('pointerleave', leave);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', focus);
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    window.addEventListener('focus', windowFocus);
    window.addEventListener('blur', blur);
    updateInteractive();
    return () => {
      live = false;
      unsubscribe();
      window.clearTimeout(hoverTimer.current);
      window.clearTimeout(hideTimer.current);
      document.removeEventListener('pointermove', track);
      document.removeEventListener('pointerleave', leave);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', focus);
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('pointerup', release, true);
      document.removeEventListener('pointercancel', release, true);
      window.removeEventListener('focus', windowFocus);
      window.removeEventListener('blur', blur);
      if (drag.current?.moved) void bridge.endMove().catch(() => {});
      void bridge.setLayout({ surface: 'none', width: 0, height: 0 }).catch(() => {});
      void bridge.setInteractive(false).catch(() => {});
    };
  }, [bridge, updateInteractive]);

  useEffect(() => {
    pointerOver.current = Boolean(document.querySelector('[data-desktop-hit]:hover'));
    updateInteractive();
  }, [native.surface, dragging, updateInteractive]);
  useEffect(() => { setPreview(false); setMenuOpen(false); setSwitcherOpen(false); stickToEnd.current = true; }, [id]);

  useEffect(() => {
    if (!bridge) return;
    let controller: AbortController;
    const refresh = () => {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void api<Health>('/api/health', { signal }).then(value => {
        if (!signal.aborted) { setHealth(value); setHealthError(''); }
      }).catch(cause => { if (!signal.aborted) setHealthError(errorMessage(cause)); });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.removeEventListener('focus', refresh); };
  }, [bridge, id, mode, menuOpen]);

  // The mounted bot's look and name; refreshed when the panel gains focus (the profile may have been edited in the main window).
  useEffect(() => {
    setProfile(null);
    if (!bridge || !id) return;
    let controller = new AbortController();
    const load = () => {
      controller.abort();
      controller = new AbortController();
      const { signal } = controller;
      void api<{ bot: { profile: BotProfile } }>(`/api/product/bots/${encodeURIComponent(id)}`, { signal }).then(result => { if (!signal.aborted) setProfile(result.bot.profile); }).catch(() => { /* The default look derived from the id stays. */ });
    };
    load();
    window.addEventListener('focus', load);
    return () => { controller.abort(); window.removeEventListener('focus', load); };
  }, [bridge, id]);

  useEffect(() => {
    if (!menuOpen && !switcherOpen) return;
    const controller = new AbortController();
    setListLoading(true);
    setListError('');
    void api<{ bots: ProductBot[] }>('/api/product/bots', { signal: controller.signal }).then(result => {
      setBots(result.bots.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }).catch(cause => { if (!controller.signal.aborted) setListError(errorMessage(cause)); })
      .finally(() => { if (!controller.signal.aborted) setListLoading(false); });
    return () => controller.abort();
  }, [menuOpen, switcherOpen]);

  // Approval details load only while the companion shows them; the orb's badge comes from the event stream alone.
  useEffect(() => {
    if (!id || mode !== 'companion' || !approvalKey) { setApprovals({ requests: [] }); return; }
    const controller = new AbortController();
    void api<{ requests: ApprovalRequest[]; botName?: string; policy?: { autoReview?: boolean } }>(`/api/approvals?sessionId=${encodeURIComponent(id)}`, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setApprovals({ requests: result.requests.filter(item => item.status === 'pending'), botName: result.botName, autoReview: result.policy?.autoReview });
    }).catch(cause => { if (!controller.signal.aborted) setErrors(current => ({ ...current, [id]: errorMessage(cause) })); });
    return () => controller.abort();
  }, [id, mode, approvalKey, approvalRevision]);

  // Ask main for a window that fits the visible surface; surfaces stay transparent until main reports the new layout.
  useLayoutEffect(() => {
    if (!bridge) return;
    let reported = -1;
    const report = (height: number) => {
      if (height === reported) return;
      reported = height;
      void bridge.setLayout({ surface, width: surfaceWidth[surface], height }).catch(cause => setBridgeError(errorMessage(cause)));
    };
    if (surface === 'none' || surface === 'companion') { report(surface === 'companion' ? companionHeight : 0); return; }
    const element = surfaceElement.current;
    if (!element) return;
    // Layout height, unaffected by the entrance scale animation.
    const measure = () => report(element.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [bridge, surface]);

  useEffect(() => {
    if (menuOpen) menu.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"], [role="menuitem"]:not(:disabled)')?.focus();
  }, [menuOpen, bots]);
  useEffect(() => {
    if (switcherOpen) switcher.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"], [role="menuitemradio"]')?.focus();
  }, [switcherOpen, bots]);

  useLayoutEffect(() => {
    const element = field.current;
    if (!element || mode !== 'companion') return;
    element.style.height = '0px';
    element.style.height = `${Math.max(20, Math.min(132, element.scrollHeight))}px`;
  }, [draft, mode]);

  useEffect(() => {
    if (!settled) return;
    if (mode === 'companion' && !loading && !switcherOpen) field.current?.focus();
    if (mode === 'quickbar') quickField.current?.focus();
  }, [mode, loading, settled, switcherOpen]);

  useEffect(() => bridge?.onCommand(command => {
    // Main makes the window take clicks to focus it; re-evaluate click-through from the pointer on the next move.
    interactive.current = null;
    if (command === 'companion') openCompanion();
    if (command === 'quick-chat') {
      window.clearTimeout(hoverTimer.current);
      setPreview(false);
      setMenuOpen(false);
      // The shortcut toggles the quick bar; with the companion open it focuses its composer instead.
      setMode(current => current === 'quickbar' ? 'orb' : current === 'companion' ? 'companion' : 'quickbar');
      window.requestAnimationFrame(() => field.current?.focus());
    }
  }), [bridge]);
  useEffect(() => bridge?.onCapture(result => {
    setCapturing(false);
    if (result.status === 'cancelled') return;
    if (result.status === 'error') {
      setPermissionHelp(result.reason === 'permission');
      if (currentId.current) { const target = currentId.current; setErrors(current => ({ ...current, [target]: result.message })); }
      return;
    }
    const capture = result.capture;
    setPermissionHelp(false);
    setCaptures(current => {
      const list = current[capture.sessionId] || [];
      const base = capture.name.replace(/\.[^.]+$/, '');
      const extension = capture.name.slice(base.length);
      let name = capture.name;
      for (let index = 2; list.some(item => item.name === name); index++) name = `${base}-${index}${extension}`;
      return { ...current, [capture.sessionId]: [...list, { ...capture, name }].slice(-5) };
    });
    setErrors(current => ({ ...current, [capture.sessionId]: '' }));
    setNotices(current => ({ ...current, [capture.sessionId]: t('캡처를 초안에 첨부했습니다. 확인 후 보내세요.', 'Capture added to the draft. Review it, then send.') }));
  }), [bridge, t]);

  const transcript = useMemo(() => {
    if (mode !== 'companion') return { entries: [] as Entry[], earlier: 0 };
    const messages = state.messages.filter(message => message.role !== 'assistant' || message.text.trim());
    const first = messages.length > transcriptLimit ? messages[messages.length - transcriptLimit].order : -Infinity;
    const items = [...messages.filter(message => message.order >= first), ...state.tools.filter(tool => tool.order >= first && !hiddenTool(tool))].sort((a, b) => a.order - b.order);
    const entries: Entry[] = [];
    for (const item of items) {
      if ('role' in item) { entries.push({ kind: 'message', key: item.key, message: item }); continue; }
      const last = entries.at(-1);
      if (last?.kind === 'tools') last.tools.push(item);
      else entries.push({ kind: 'tools', key: item.key, tools: [item] });
    }
    return { entries, earlier: Math.max(0, messages.length - transcriptLimit) };
  }, [mode, state.messages, state.tools]);
  const streamingKey = running ? state.messages.findLast(message => message.role === 'assistant' && message.turnId === session?.activeTurnId)?.key : undefined;
  const lastEntry = transcript.entries.at(-1);
  const waitingForText = running && !(lastEntry?.kind === 'message' && lastEntry.message.key === streamingKey);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element && stickToEnd.current) element.scrollTop = element.scrollHeight;
  }, [transcript, approvals, waitingForText, settled]);

  function startCapture() {
    if (!bridge || !id || capturing) return;
    setCapturing(true);
    setPermissionHelp(false);
    setErrors(current => ({ ...current, [id]: '' }));
    void bridge.capture().catch(cause => { setCapturing(false); setErrors(current => ({ ...current, [id]: errorMessage(cause) })); });
  }

  function removeCapture(captureName: string) {
    if (!id) return;
    setCaptures(current => ({ ...current, [id]: (current[id] || []).filter(item => item.name !== captureName) }));
  }

  function openCompanion() {
    window.clearTimeout(hoverTimer.current);
    window.clearTimeout(hideTimer.current);
    setPreview(false);
    setMenuOpen(false);
    stickToEnd.current = true;
    setMode('companion');
  }

  function collapse() {
    setSwitcherOpen(false);
    setMode('orb');
    orb.current?.focus();
  }

  function pickFiles() {
    picking.current = true;
    input.current?.click();
  }

  function hoverStart() {
    pointerOver.current = true;
    updateInteractive();
    window.clearTimeout(hideTimer.current);
    window.clearTimeout(hoverTimer.current);
    if (mode === 'orb' && !menuOpen && !drag.current) hoverTimer.current = window.setTimeout(() => setPreview(true), 250);
  }

  function hoverEnd() {
    window.clearTimeout(hoverTimer.current);
    hideTimer.current = window.setTimeout(() => setPreview(false), 150);
  }

  function changeDraft(value: string) {
    if (!id) return;
    versions.current[id] = (versions.current[id] || 0) + 1;
    setDrafts(current => ({ ...current, [id]: value }));
  }

  async function send() {
    if (!bridge || !id || !session || (!draft.trim() && !pendingCaptures.length) || loading || operationLocks.current.has(id)) return;
    if (blocker) return;
    if (pendingCaptures.length && running) {
      setErrors(current => ({ ...current, [id]: t('응답이 끝난 뒤 캡처와 함께 보낼 수 있습니다.', 'Captures can be sent after the current response finishes.') }));
      return;
    }
    const submitted = draft.trim();
    const revision = versions.current[id] || 0;
    const attached = pendingCaptures;
    operationLocks.current.add(id);
    setBusy(current => ({ ...current, [id]: 'sending' }));
    setErrors(current => ({ ...current, [id]: '' }));
    try {
      // Upload accepted captures to the workspace root (once each, even across retries), then reference them in the text.
      for (const capture of attached) {
        const key = `${id}:${capture.name}`;
        if (uploadedCaptures.current.has(key)) continue;
        const bytes = Uint8Array.from(atob(capture.dataUrl.slice(capture.dataUrl.indexOf(',') + 1)), character => character.charCodeAt(0));
        await api<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/files?name=${encodeURIComponent(capture.name)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
        });
        uploadedCaptures.current.add(key);
      }
      const text = withAttachments(submitted, attached.map(capture => capture.name));
      const result = await api<{ turnId: string; queued: boolean }>(`/api/sessions/${encodeURIComponent(id)}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, mode: 'queue' }),
      });
      if (!result.queued) acceptTurn(id, result.turnId);
      setCaptures(current => ({ ...current, [id]: (current[id] || []).filter(item => !attached.includes(item)) }));
      for (const capture of attached) uploadedCaptures.current.delete(`${id}:${capture.name}`);
      if ((versions.current[id] || 0) === revision) setDrafts(current => ({ ...current, [id]: '' }));
      setNotices(current => ({ ...current, [id]: result.queued ? t('추가 지시가 대기열에 있습니다.', 'Additional instruction queued.') : '' }));
      if (currentId.current === id) stickToEnd.current = true;
    } catch (cause) {
      setErrors(current => ({ ...current, [id]: errorMessage(cause) }));
    } finally {
      operationLocks.current.delete(id);
      setBusy(current => ({ ...current, [id]: '' }));
    }
  }

  function submitQuick() {
    if (!draft.trim() && !pendingCaptures.length) return;
    openCompanion();
    void send();
  }

  async function stop() {
    if (!id || !running || operationLocks.current.has(id)) return;
    operationLocks.current.add(id);
    setBusy(current => ({ ...current, [id]: 'stopping' }));
    try { await api<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST' }); }
    catch (cause) { setErrors(current => ({ ...current, [id]: errorMessage(cause) })); }
    finally { operationLocks.current.delete(id); setBusy(current => ({ ...current, [id]: '' })); }
  }

  async function upload(files: File[]) {
    picking.current = false;
    if (!id || !session || running || loading || operationLocks.current.has(id) || !files.length) return;
    openCompanion();
    if (files.some(file => file.size > 20 * 1024 * 1024)) {
      setErrors(current => ({ ...current, [id]: t('파일은 각각 20 MB 이하여야 합니다.', 'Each file must be at most 20 MB.') })); return;
    }
    operationLocks.current.add(id);
    setBusy(current => ({ ...current, [id]: 'uploading' }));
    setErrors(current => ({ ...current, [id]: '' }));
    setNotices(current => ({ ...current, [id]: '' }));
    const uploaded: string[] = [];
    try {
      for (const file of files) {
        await api<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/files?name=${encodeURIComponent(file.name)}`, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
        });
        uploaded.push(file.name);
        setNotices(current => ({ ...current, [id]: `${t('첨부됨', 'Attached')}: ${uploaded.join(', ')}` }));
      }
    } catch (cause) { setErrors(current => ({ ...current, [id]: errorMessage(cause) })); }
    finally { operationLocks.current.delete(id); setBusy(current => ({ ...current, [id]: '' })); }
  }

  function startMove(event: PointerEvent<HTMLButtonElement>) {
    if (!bridge || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, x: event.screenX, y: event.screenY, moved: false };
    suppressClick.current = false;
    window.clearTimeout(hoverTimer.current);
  }

  /** Tilts the glass orb toward the cursor: one style write per frame, transform-only, skipped while dragging or under reduced motion. */
  function tilt(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.moved || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number) => Math.max(-1, Math.min(1, value));
    tiltPoint.current = { x: clamp((event.clientX - rect.left) / rect.width * 2 - 1), y: clamp((event.clientY - rect.top) / rect.height * 2 - 1) };
    if (tiltFrame.current) return;
    tiltFrame.current = window.requestAnimationFrame(() => {
      tiltFrame.current = 0;
      const body = orbBody.current;
      if (!body) return;
      body.style.setProperty('--dp-tx', tiltPoint.current.x.toFixed(3));
      body.style.setProperty('--dp-ty', tiltPoint.current.y.toFixed(3));
    });
  }

  function untilt() {
    window.cancelAnimationFrame(tiltFrame.current);
    tiltFrame.current = 0;
    orbBody.current?.style.removeProperty('--dp-tx');
    orbBody.current?.style.removeProperty('--dp-ty');
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    tilt(event);
    const current = drag.current;
    if (!bridge || !current || current.pointerId !== event.pointerId) return;
    if (!current.moved && Math.hypot(event.screenX - current.x, event.screenY - current.y) < 5) return;
    if (!current.moved) {
      untilt();
      current.moved = true;
      suppressClick.current = true;
      setDragging(true);
      setPreview(false);
      setMenuOpen(false);
      // Like a chat head, picking the orb up folds its conversation away; the draft stays.
      setMode('orb');
      void bridge.beginMove().then(() => bridge.move()).catch(cause => setBridgeError(errorMessage(cause)));
    } else void bridge.move().catch(cause => setBridgeError(errorMessage(cause)));
  }

  function endMove(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    setDragging(false);
    if (current.moved) void bridge?.endMove().catch(cause => setBridgeError(errorMessage(cause)));
  }

  function closeMenu() { setMenuOpen(false); orb.current?.focus(); }
  function closeSwitcher() { setSwitcherOpen(false); switchButton.current?.focus(); }

  function keyDown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (switcherOpen) closeSwitcher();
    else if (menuOpen) closeMenu();
    else if (mode !== 'orb') collapse();
    else setPreview(false);
  }

  function menuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)'));
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  const dropTarget = {
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setFileOver(true); } },
    onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileOver(false); },
    onDrop: (event: DragEvent) => { event.preventDefault(); setFileOver(false); void upload(Array.from(event.dataTransfer.files)); },
  };

  const botChoices = (after: () => void) => <>
    {listLoading && !bots.length && <div className="dp-menu-status" role="status">{t('봇 불러오는 중…', 'Loading bots…')}</div>}
    {listError && <div className="dp-menu-status is-error" role="alert">{listError}</div>}
    {!listLoading && !listError && !bots.length && <div className="dp-menu-status">{t('메인 창에서 봇을 만드세요.', 'Create a bot in the main window.')}</div>}
    {bots.map(item => <button type="button" role="menuitemradio" aria-checked={item.id === id} key={item.id} onClick={() => {
      if (item.id === id) { after(); return; }
      void bridge?.mount(item.id).then(after).catch(cause => setListError(errorMessage(cause)));
    }}>
      <BotAvatar profile={item.profile} id={item.id} title={item.title} size={24} decorative />
      <span className="dp-choice-text"><span className="dp-choice-title">{item.profile.label || item.title}</span><span className="dp-choice-meta">{item.provider === 'claude' ? 'Claude' : 'Codex'}{item.status === 'running' ? ` · ${t('응답 중', 'Responding')}` : ''}</span></span>
      {item.id === id && <Icon name="check" size={14} className="dp-choice-check" />}
    </button>)}
  </>;

  if (!bridge) return <main className="desktop-launch-message"><h1>{t('바탕화면에서 My-bot 열기', 'Open My-bot on your desktop')}</h1><p>{t('빠른 채팅은 데스크톱 앱에서 사용할 수 있습니다. 프로젝트에서 실행하세요:', 'Quick chat is available in the desktop app. Run in the project:')} <code>npm run desktop</code></p><a href="/">{t('대화창으로 돌아가기', 'Return to conversations')}</a></main>;

  const { orb: orbSize, gap, pad } = desktopPanelMetrics;
  const orbLabel = [name, running ? t('응답 중', 'Responding') : t('빠른 대화', 'Quick chat'), approvalKey ? t('승인 대기', 'Approval waiting') : '', unread ? t(`읽지 않음 ${unread}개`, `${unread} unread`) : ''].filter(Boolean).join(' · ');
  const captureButton = <button className="dp-tool" type="button" aria-label={t('화면 캡처해서 초안에 첨부', 'Capture screen into draft')} title={t('창 또는 영역 캡처 · 보내기 전에 확인', 'Capture a window or region · reviewed before sending')} onClick={startCapture} disabled={!session || capturing || currentBusy === 'sending'}><CaptureGlyph /></button>;
  const surfaceProps = { 'data-desktop-hit': true, 'data-settled': settled };

  return <div className={`desktop-panel desktop-panel--${native.composerSide} desktop-panel--${native.menuSide}${native.surface === 'quickbar' ? ' desktop-panel--quickbar' : ''}`} style={{ '--dp-orb': `${orbSize}px`, '--dp-gap': `${gap}px`, '--dp-pad': `${pad}px`, '--dp-max-w': `${native.maxContentWidth || surfaceWidth.companion}px`, '--dp-max-h': `${native.maxContentHeight || companionHeight}px` } as CSSProperties} onKeyDown={keyDown} onPointerDown={event => {
    if (!(event.target instanceof Element)) return;
    if (menuOpen && !event.target.closest('.desktop-menu')) setMenuOpen(false);
    if (switcherOpen && !event.target.closest('.dp-switcher, .dp-switch')) setSwitcherOpen(false);
  }}>
    <button ref={orb} className={`desktop-orb${running ? ' is-running' : ''}${dragging ? ' is-dragging' : ''}${fileOver ? ' is-file-over' : ''}${mode === 'companion' ? ' is-open' : ''}`} data-desktop-hit aria-label={orbLabel} aria-haspopup="dialog" aria-expanded={mode === 'companion'} aria-controls="desktop-companion" onPointerEnter={hoverStart} onPointerLeave={() => { untilt(); hoverEnd(); }} onPointerDown={startMove} onPointerMove={move} onPointerUp={endMove} onPointerCancel={endMove} onLostPointerCapture={endMove} onClick={() => {
      if (suppressClick.current) { suppressClick.current = false; return; }
      if (mode === 'companion') collapse(); else openCompanion();
    }} onContextMenu={event => { event.preventDefault(); setPreview(false); setMode('orb'); setMenuOpen(value => !value); }} onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); setPreview(false); setMode('orb'); setMenuOpen(true); }
    }} {...dropTarget}>
      {(running || mode === 'companion' || fileOver) && <span className="dp-orb-halo" aria-hidden="true" />}
      <span ref={orbBody} className="dp-orb-body" aria-hidden="true">
        <span className="dp-bear-drop"><i style={{ clipPath: bearClip }} /></span>
        <Bear />
        <span className="dp-bear-gloss" style={{ clipPath: bearClip }}><i className="dp-bear-pin" />{running && <i className="dp-bear-sweep" />}</span>
      </span>
      {approvalKey && <span className="dp-orb-alert" aria-hidden="true" />}
      {unread > 0 && <span className="dp-orb-count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
    </button>

    {surface === 'preview' && <button ref={element => { surfaceElement.current = element; }} className={`desktop-preview desktop-surface${inlineError ? ' is-error' : ''}`} {...surfaceProps} onPointerEnter={hoverStart} onPointerLeave={hoverEnd} onClick={openCompanion} aria-label={t('빠른 대화 열기', 'Open quick chat')} aria-describedby="desktop-reply-text">
      <span className="dp-preview-head"><strong>{name}</strong>{running ? <span className="dp-preview-status is-live">{t('응답 중', 'Responding')}</span> : approvalKey ? <span className="dp-preview-status is-alert">{t('승인 대기', 'Needs approval')}</span> : unread > 0 ? <span className="dp-preview-status">{t(`새 답장 ${unread}`, `${unread} new`)}</span> : null}</span>
      <span id="desktop-reply-text" className="dp-preview-text" role={inlineError ? 'alert' : 'status'}>{latestAnswer && !inlineError ? <ReactMarkdown remarkPlugins={[[remarkGfm, { singleTilde: false }]]} allowedElements={['img', 'br']} unwrapDisallowed components={{ img: ({ alt }) => alt || t('이미지', 'Image'), br: () => ' ' }}>{replyText.slice(0, 4096)}</ReactMarkdown> : replyText}</span>
    </button>}

    {surface === 'menu' && <div ref={element => { menu.current = element; surfaceElement.current = element; }} className="desktop-menu dp-menu desktop-surface" role="menu" aria-label={t('빠른 대화 설정', 'Quick chat settings')} {...surfaceProps} onKeyDown={menuKeyDown}>
      <div className="dp-menu-heading">{t('봇 전환', 'Switch bot')}<span className="dp-menu-model">{modelLabel}</span></div>
      {botChoices(closeMenu)}
      <div role="separator" />
      <button type="button" role="menuitem" disabled={!id} onClick={() => { if (id) void bridge.openSession(id).then(closeMenu).catch(cause => setListError(errorMessage(cause))); }}><Icon name="link-external" size={15} />{t('전체 대화 열기', 'Open full conversation')}</button>
      <button type="button" role="menuitem" disabled={!session || running || Boolean(currentBusy)} onClick={() => { closeMenu(); openCompanion(); pickFiles(); }}><Icon name="paperclip" size={15} />{t('파일 첨부…', 'Attach files…')}</button>
      <button type="button" role="menuitem" disabled={!session || capturing || Boolean(currentBusy)} onClick={() => { closeMenu(); startCapture(); }}><CaptureGlyph />{t('화면 캡처해서 첨부…', 'Capture screen…')}</button>
      <button type="button" role="menuitem" onClick={() => { void bridge.unmount().then(closeMenu).catch(cause => setListError(errorMessage(cause))); }}><Icon name="close" size={15} />{t('바탕화면에서 제거', 'Remove from desktop')}</button>
    </div>}

    {surface === 'companion' && <section ref={element => { surfaceElement.current = element; }} id="desktop-companion" className={`desktop-companion desktop-surface${fileOver ? ' is-file-over' : ''}`} role="dialog" aria-label={t(`${name}와 빠른 대화`, `Quick chat with ${name}`)} {...surfaceProps} {...dropTarget}>
      <header className="dp-header">
        <button ref={switchButton} type="button" className="dp-switch" aria-haspopup="menu" aria-expanded={switcherOpen} title={t('봇 전환', 'Switch bot')} onClick={() => setSwitcherOpen(value => !value)}>
          <BotAvatar profile={profile ?? undefined} id={id ?? undefined} title={session?.title} size={30} status={running ? 'working' : undefined} decorative />
          <span className="dp-switch-text"><span className="dp-switch-name"><strong>{name}</strong><Icon name="chevron-down" size={13} /></span><span className="dp-model-chip" title={session?.resolvedModel ? `SDK: ${session.resolvedModel}` : modelLabel}>{modelLabel}</span></span>
        </button>
        <div className="dp-header-actions">
          <button type="button" className="dp-icon" aria-label={t('전체 대화 열기', 'Open full conversation')} title={t('전체 대화 열기', 'Open full conversation')} disabled={!id} onClick={() => { if (id) void bridge.openSession(id).catch(cause => setErrors(current => ({ ...current, [id]: errorMessage(cause) }))); }}><Icon name="link-external" size={15} /></button>
          <button type="button" className={`dp-icon${pinned ? ' is-active' : ''}`} aria-pressed={pinned} aria-label={t('열어 두기', 'Keep open')} title={pinned ? t('고정됨 · 다른 곳을 눌러도 열려 있음', 'Pinned · stays open when you click elsewhere') : t('고정 · 다른 곳을 눌러도 열어 두기', 'Pin · keep open when you click elsewhere')} onClick={() => setPinned(value => !value)}><Icon name="pin" size={15} filled={pinned} /></button>
          <button type="button" className="dp-icon" aria-label={t('닫기', 'Close')} title={t('닫기 · Esc', 'Close · Esc')} onClick={collapse}><Icon name="close" size={15} /></button>
        </div>
      </header>
      {switcherOpen && <div ref={switcher} className="dp-switcher dp-menu" role="menu" aria-label={t('봇 전환', 'Switch bot')} onKeyDown={menuKeyDown}>{botChoices(closeSwitcher)}</div>}

      <div ref={scroller} className="dp-scroll" onScroll={event => { const element = event.currentTarget; stickToEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48; }}>
        {loading ? <p className="dp-empty" role="status">{t('대화 불러오는 중…', 'Loading conversation…')}</p>
          : !transcript.entries.length && !running ? <div className="dp-empty">
            <BotAvatar profile={profile ?? undefined} id={id ?? undefined} title={session?.title} size={52} decorative />
            <strong>{name}</strong>
            <span>{t('무엇을 도와드릴까요?', 'How can I help?')}</span>
          </div>
          : <div className="dp-transcript">
            {transcript.earlier > 0 && <button type="button" className="dp-earlier" onClick={() => { if (id) void bridge.openSession(id).catch(cause => setErrors(current => ({ ...current, [id]: errorMessage(cause) }))); }}>{t(`이전 메시지 ${transcript.earlier}개 · 전체 대화에서 보기`, `${transcript.earlier} earlier messages · open full conversation`)}</button>}
            {transcript.entries.map(entry => entry.kind === 'tools'
              ? <ToolChip key={`tools:${entry.key}`} tools={entry.tools} turnStatuses={state.turnStatuses} activeTurnId={running ? session?.activeTurnId : undefined} sessionId={id!} locale={locale} t={t} />
              : <article key={entry.key} className={`message ${entry.message.role}${entry.message.role === 'user' && entry.message.source ? ' incoming' : ''}`}>
                <div className="message-body">
                  <span className="sr-only">{entry.message.role === 'user' ? t('나', 'You') : entry.message.role === 'error' ? t('실행 오류', 'Execution error') : name}</span>
                  {entry.message.role === 'assistant'
                    ? <MessageMarkdown className="message-content markdown" text={entry.message.text} sessionId={id} streaming={entry.message.key === streamingKey} t={t} />
                    : (() => {
                      const sent = splitAttachments(entry.message.text);
                      if (!sent.names.length || !id) return <div className="message-content message-text">{entry.message.text}</div>;
                      return <><MessageAttachments sessionId={id} names={sent.names} />{sent.text.trim() && <div className="message-content message-text">{sent.text}</div>}</>;
                    })()}
                </div>
              </article>)}
            {approvals.requests.length > 0 && id && <div className="dp-approvals" aria-label={t('승인 대기', 'Pending approvals')}>
              {approvals.requests.map(request => <InlineApprovalCard key={request.id} sessionId={id} request={request} botName={approvals.botName} autoReview={approvals.autoReview} onChange={() => setApprovalRevision(value => value + 1)} t={t} />)}
            </div>}
            {waitingForText && <div className="dp-working" role="status"><span className="typing-dots" aria-hidden="true"><i /><i /><i /></span><span>{currentBusy === 'stopping' ? t('중지하는 중…', 'Stopping…') : approvalKey ? t('승인을 기다리는 중', 'Waiting for your approval') : state.statusMessage || t('응답을 준비하고 있습니다…', 'Preparing a response…')}</span></div>}
            {!running && session?.status === 'cancelled' && <p className="dp-status-line">{t('실행을 중지했습니다. 이어서 대화할 수 있습니다.', 'Execution stopped. You can continue the conversation.')}</p>}
          </div>}
      </div>

      <form className="dp-composer" onSubmit={event => { event.preventDefault(); void send(); }}>
        {(inlineError || notice) && <div className={`dp-notice${inlineError ? ' is-error' : ''}`} role={inlineError ? 'alert' : 'status'} title={inlineError || notice}><span>{inlineError || notice}</span>{permissionHelp && inlineError && <button type="button" className="dp-inline-link" onClick={() => { void bridge.openSystemSettings('screen-recording').catch(cause => { if (id) setErrors(current => ({ ...current, [id]: errorMessage(cause) })); }); }}>{t('설정 열기', 'Open Settings')}</button>}</div>}
        <div className="dp-field">
          {pendingCaptures.length > 0 && <ul className="dp-captures" aria-label={t('초안에 첨부된 캡처', 'Captures attached to the draft')}>{pendingCaptures.map(capture => <li key={capture.name}><img src={capture.dataUrl} alt={capture.name} title={`${capture.name} · ${capture.width}×${capture.height}`} /><button type="button" aria-label={`${t('캡처 제거', 'Remove capture')}: ${capture.name}`} title={t('캡처 제거', 'Remove capture')} onClick={() => removeCapture(capture.name)} disabled={currentBusy === 'sending'}><Icon name="close" size={11} /></button></li>)}</ul>}
          <textarea ref={field} spellCheck={spellCheck} aria-label={`${name}: ${t('메시지 보내기', 'Send message')}`} placeholder={currentBusy === 'uploading' ? t('파일 첨부 중…', 'Attaching files…') : running ? t('추가 지시를 보내세요', 'Send an additional instruction') : t(`${name}에게 메시지`, `Message ${name}`)} value={draft} onChange={event => changeDraft(event.target.value)} rows={1} maxLength={32000} disabled={!id || !session || loading || currentBusy === 'sending'} onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void send(); }
          }} />
          <div className="dp-toolbar">
            <button className="dp-tool" type="button" aria-label={t('파일 첨부', 'Attach files')} title={t('파일 첨부 · 파일을 끌어다 놓아도 됩니다', 'Attach files · or drop them here')} onClick={pickFiles} disabled={!session || running || Boolean(currentBusy)}><Icon name="paperclip" size={16} /></button>
            {captureButton}
            <span className="dp-hint">{running ? t('응답 중 · 보내면 대기열에 추가돼요', 'Responding · new messages are queued') : t('Enter 보내기 · Shift+Enter 줄바꿈', 'Enter to send · Shift+Enter for a new line')}</span>
            {running && <button className={`dp-send${hasDraft ? ' is-secondary' : ''}`} type="button" aria-label={t('현재 실행 및 대기열 중지', 'Stop current turn and queue')} title={t('현재 실행 및 대기열 중지', 'Stop current turn and queue')} onClick={() => void stop()} disabled={Boolean(currentBusy)}><svg viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><rect x="5" y="5" width="10" height="10" rx="2" fill="currentColor" /></svg></button>}
            {/* While a turn runs, an empty composer offers only Stop (ChatGPT/Claude pattern); typing brings back Send, which queues. */}
            {(!running || hasDraft) && <button className="dp-send" type="submit" aria-label={running ? t('추가 지시 대기열에 보내기', 'Queue additional instruction') : t('메시지 보내기', 'Send message')} title={running ? t('대기열에 추가', 'Add to queue') : t('보내기', 'Send')} disabled={!hasDraft || !session || loading || Boolean(currentBusy) || Boolean(blocker)}><Icon name="arrow-up" size={16} /></button>}
          </div>
        </div>
      </form>
    </section>}

    {surface === 'quickbar' && <form ref={element => { surfaceElement.current = element; }} className="desktop-quickbar desktop-surface" role="dialog" aria-label={t(`${name}에게 빠르게 묻기`, `Quick ask ${name}`)} {...surfaceProps} onSubmit={event => { event.preventDefault(); submitQuick(); }}>
      <div className="dp-qb">
        <BotAvatar profile={profile ?? undefined} id={id ?? undefined} title={session?.title} size={30} decorative />
        <textarea ref={quickField} className="dp-qb-input" rows={1} wrap="off" spellCheck={spellCheck} aria-label={`${name}: ${t('메시지 보내기', 'Send message')}`} placeholder={running ? t(`${name}에게 추가 지시`, `Add an instruction for ${name}`) : t(`${name}에게 물어보기`, `Ask ${name}`)} value={draft} onChange={event => changeDraft(event.target.value)} maxLength={32000} disabled={!id || !session || loading} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); submitQuick(); }
        }} />
        {pendingCaptures.length > 0 && <span className="dp-qb-chip" title={pendingCaptures.map(capture => capture.name).join(', ')}><CaptureGlyph />{pendingCaptures.length}</span>}
        <button type="submit" className="dp-send" aria-label={t('보내고 대화 열기', 'Send and open chat')} title={t('보내기 · Enter', 'Send · Enter')} disabled={(!draft.trim() && !pendingCaptures.length) || !session || loading || Boolean(blocker)}><Icon name="arrow-up" size={17} /></button>
      </div>
      {(blocker && (health || healthError)) || running ? <p className={`dp-qb-note${blocker ? ' is-error' : ''}`} role={blocker ? 'alert' : 'status'}>{blocker || t('응답 중 · 보내면 대기열에 추가돼요', 'Responding · your message will be queued')}</p> : null}
    </form>}

    <input ref={input} className="desktop-file-input" type="file" multiple tabIndex={-1} aria-label={t('대화에 파일 첨부', 'Attach files to conversation')} onChange={event => { const files = Array.from(event.target.files || []); event.target.value = ''; void upload(files); }} />
  </div>;
}
