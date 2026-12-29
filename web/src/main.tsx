import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Every stylesheet, in cascade order: component styles first, global theme/shell styles last (they win ties).
// Listing them here keeps one stylesheet with this order even though App and DesktopPanel load as separate chunks;
// a component stylesheet missing from this list would load later, after the globals (server/web-styles.test.ts checks).
import './model-picker.css';
import './icons.css';
import './setup-panel.css';
import 'katex/dist/katex.min.css';
import './message-markdown.css';
import './artifact-panel.css';
import './bot-avatar.css';
import './bot-presence.css';
import './approval-panel.css';
import './host-command-mode.css';
import './automation-panel.css';
import './inbox-lane.css';
import './inbox-sources.css';
import './incoming-message.css';
import './product-panels.css';
import './computer-panel.css';
import './connectors.css';
import './cabinet.css';
import './history-panel.css';
import './google-panel.css';
import './dooray-panel.css';
import './grok-panels.css';
import './settings-layout.css';
import './connections-layout.css';
import './bot-management.css';
import './native-features.css';
import './webauthn-consent.css';
import './feature-shell.css';
import './theme.css';
import './styles.css';
import './desktop-panel.css';

// Bundled UI fonts (SIL OFL): Pretendard for Korean and Latin text, JetBrains Mono for code. Subsets load per character range.
import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css';
import '@fontsource-variable/jetbrains-mono';

const desktopPanel = new URLSearchParams(window.location.search).get('desktop') === 'panel';

// Each window loads only its own UI: the always-resident desktop panel never parses the full workspace app, and vice versa.
// Separate import() statements: Vite merges preload dependencies of imports that share one expression.
async function loadRoot() {
  if (desktopPanel) return (await import('./DesktopPanel')).default;
  return (await import('./App')).default;
}
const root = createRoot(document.getElementById('root')!);
void loadRoot().then(Root => root.render(<StrictMode><Root /></StrictMode>));
