import { Menu, nativeImage, Tray } from 'electron';
import type { MenuItemConstructorOptions } from 'electron';

export interface TrayBot { id: string; title: string; running: boolean; unread: number; pinned: boolean }
export interface TrayModel { locale: 'ko' | 'en'; bots: TrayBot[]; mountedId: string | null; lastId: string | null; canCapture: boolean }
export interface TrayActions {
  openMain(): void; openSession(id: string): void; mount(id: string): void; unmount(): void;
  quickChat(): void; capture(): void; preferences(): void; quit(): void;
}

/** Menu-bar presence that lives for the whole app lifetime, independent of the main window. */
export class DesktopTray {
  private readonly tray: Tray;
  /**
   * macOS: `iconPath` is the 18 pt template PNG; Electron picks up its `@2x` sibling and template suffix automatically.
   * Elsewhere it is the full-color app icon, scaled to the 16 px notification-area size at common display scales.
   */
  constructor(private readonly actions: TrayActions, iconPath: string) {
    let icon = nativeImage.createFromPath(iconPath);
    if (process.platform === 'darwin') icon.setTemplateImage(true);
    else {
      const source = icon;
      icon = nativeImage.createEmpty();
      for (const scaleFactor of [1, 1.25, 1.5, 2]) {
        const size = Math.round(16 * scaleFactor);
        icon.addRepresentation({ scaleFactor, buffer: source.resize({ width: size, height: size, quality: 'best' }).toPNG() });
      }
    }
    this.tray = new Tray(icon);
    this.tray.setToolTip('My-bot');
    this.tray.setIgnoreDoubleClickEvents(true);
    // Windows convention: left click opens the app, right click shows the menu.
    if (process.platform === 'win32') this.tray.on('click', () => this.actions.openMain());
  }

  update(model: TrayModel): void {
    const ko = model.locale === 'ko';
    const t = (korean: string, english: string) => ko ? korean : english;
    const unread = model.bots.reduce((sum, bot) => sum + bot.unread, 0);
    const running = model.bots.filter(bot => bot.running).length;
    this.tray.setTitle(unread ? String(unread) : '', { fontType: 'monospacedDigit' });
    this.tray.setToolTip(['My-bot', running ? t(`${running}개 실행 중`, `${running} running`) : '', unread ? t(`읽지 않음 ${unread}`, `${unread} unread`) : ''].filter(Boolean).join(' · '));
    const mounted = model.bots.find(bot => bot.id === model.mountedId);
    const botItem = (bot: TrayBot): MenuItemConstructorOptions => ({
      label: `${bot.running ? '● ' : ''}${bot.title.slice(0, 60) || 'My-bot'}${bot.unread ? `  (${bot.unread})` : ''}`,
      sublabel: [bot.pinned ? t('고정됨', 'Pinned') : '', bot.running ? t('실행 중', 'Running') : ''].filter(Boolean).join(' · ') || undefined,
      submenu: [
        { label: t('대화 열기', 'Open conversation'), click: () => this.actions.openSession(bot.id) },
        bot.id === model.mountedId
          ? { label: t('바탕화면에서 제거', 'Remove from desktop'), click: () => this.actions.unmount() }
          : { label: t('바탕화면 빠른 대화로 고정', 'Mount as quick chat'), click: () => this.actions.mount(bot.id) },
      ],
    });
    const pinned = model.bots.filter(bot => bot.pinned);
    const recent = model.bots.filter(bot => !bot.pinned).slice(0, Math.max(0, 8 - Math.min(pinned.length, 8)));
    const template: MenuItemConstructorOptions[] = [
      { label: t('My-bot 열기', 'Open My-bot'), click: () => this.actions.openMain() },
      { label: mounted ? t(`빠른 대화: ${mounted.title.slice(0, 40)}`, `Quick chat: ${mounted.title.slice(0, 40)}`) : t('빠른 대화', 'Quick chat'), enabled: !!model.mountedId, click: () => this.actions.quickChat() },
      { label: t('화면 캡처해서 첨부…', 'Capture screen into quick chat…'), enabled: model.canCapture, click: () => this.actions.capture() },
      { type: 'separator' },
    ];
    if (pinned.length) template.push({ label: t('고정된 봇', 'Pinned bots'), enabled: false }, ...pinned.slice(0, 8).map(botItem), { type: 'separator' });
    if (recent.length) template.push({ label: t('최근 봇', 'Recent bots'), enabled: false }, ...recent.map(botItem), { type: 'separator' });
    if (!model.bots.length) template.push({ label: t('봇이 없습니다', 'No bots yet'), enabled: false }, { type: 'separator' });
    template.push(
      model.mountedId
        ? { label: t('빠른 대화 고정 해제', 'Unmount quick chat'), click: () => this.actions.unmount() }
        : { label: t('마지막 봇 고정', 'Mount last bot'), enabled: !!model.lastId, click: () => { if (model.lastId) this.actions.mount(model.lastId); } },
      { label: t('환경설정…', 'Preferences…'), click: () => this.actions.preferences() },
      { type: 'separator' },
      { label: t('My-bot 종료', 'Quit My-bot'), click: () => this.actions.quit() },
    );
    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  destroy(): void { if (!this.tray.isDestroyed()) this.tray.destroy(); }
}
