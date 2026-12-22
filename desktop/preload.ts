import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { CaptureOverlayBridge, ClaudeChatsStatus, DesktopBridge, DesktopCaptureResult, DesktopLayoutRequest, DesktopState, DesktopCommand } from '../shared/desktop.js';

if (process.argv.includes('--my-bot-capture-overlay')) {
  // Capture overlays receive only the selection API; main also verifies the sender is a live overlay.
  const capture: CaptureOverlayBridge = {
    init: () => ipcRenderer.invoke('capture:init'),
    selectRegion: rect => ipcRenderer.invoke('capture:selectRegion', rect),
    selectWindow: id => ipcRenderer.invoke('capture:selectWindow', id),
    cancel: () => ipcRenderer.invoke('capture:cancel'),
  };
  contextBridge.exposeInMainWorld('agentDeskCapture', capture);
} else {
  if (process.platform === 'darwin') {
    ipcRenderer.on('desktop:windowInsets', (_event, left: number, top: number) => {
      document.documentElement.style.setProperty('--mac-controls-left', `${left}px`);
      document.documentElement.style.setProperty('--mac-controls-top', `${top}px`);
    });
  }
  const bridge: DesktopBridge = {
    platform: process.platform,
    readState: () => ipcRenderer.invoke('desktop:readState'),
    mount: (sessionId: string) => ipcRenderer.invoke('desktop:mount', sessionId),
    unmount: () => ipcRenderer.invoke('desktop:unmount'),
    openSession: (sessionId: string) => ipcRenderer.invoke('desktop:openSession', sessionId),
    setInteractive: (interactive: boolean) => ipcRenderer.invoke('desktop:setInteractive', interactive),
    beginMove: () => ipcRenderer.invoke('desktop:beginMove'),
    move: () => ipcRenderer.invoke('desktop:move'),
    endMove: () => ipcRenderer.invoke('desktop:endMove'),
    setLayout: (request: DesktopLayoutRequest) => ipcRenderer.invoke('desktop:setLayout', request),
    markRead: (sessionId: string) => ipcRenderer.invoke('desktop:markRead', sessionId),
    nativeStatus: () => ipcRenderer.invoke('desktop:nativeStatus'),
    refreshPreferences: () => ipcRenderer.invoke('desktop:refreshPreferences'),
    restartForUpdate: () => ipcRenderer.invoke('desktop:restartForUpdate'),
    relaunch: () => ipcRenderer.invoke('desktop:relaunch'),
    capture: () => ipcRenderer.invoke('desktop:capture'),
    openSystemSettings: pane => ipcRenderer.invoke('desktop:openSystemSettings', pane),
    openCabinet: request => ipcRenderer.invoke('desktop:openCabinet', request),
    testNotification: () => ipcRenderer.invoke('desktop:testNotification'),
    onCommand: (listener: (command: DesktopCommand) => void) => {
      const receive = (_event: IpcRendererEvent, command: DesktopCommand) => listener(command);
      ipcRenderer.on('desktop:command', receive);
      ipcRenderer.send('desktop:commandListenerReady');
      return () => { ipcRenderer.removeListener('desktop:command', receive); };
    },
    onState: (listener: (state: DesktopState) => void) => {
      const receive = (_event: IpcRendererEvent, state: DesktopState) => listener(state);
      ipcRenderer.on('desktop:state', receive);
      return () => { ipcRenderer.removeListener('desktop:state', receive); };
    },
    onOpenSession: (listener: (sessionId: string) => void) => {
      const receive = (_event: IpcRendererEvent, sessionId: string) => listener(sessionId);
      ipcRenderer.on('desktop:openSession', receive);
      ipcRenderer.send('desktop:sessionListenerReady');
      return () => { ipcRenderer.removeListener('desktop:openSession', receive); };
    },
    onCapture: (listener: (result: DesktopCaptureResult) => void) => {
      const receive = (_event: IpcRendererEvent, result: DesktopCaptureResult) => listener(result);
      ipcRenderer.on('desktop:capture', receive);
      return () => { ipcRenderer.removeListener('desktop:capture', receive); };
    },
    claudeChats: action => ipcRenderer.invoke('desktop:claudeChats', action),
    onClaudeChats: (listener: (status: ClaudeChatsStatus) => void) => {
      const receive = (_event: IpcRendererEvent, status: ClaudeChatsStatus) => listener(status);
      ipcRenderer.on('desktop:claudeChats', receive);
      return () => { ipcRenderer.removeListener('desktop:claudeChats', receive); };
    },
  };
  contextBridge.exposeInMainWorld('agentDeskDesktop', bridge);
}
