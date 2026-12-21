import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/base.css';
import { App } from './App';
import { initNotify } from './lib/notify';
import { initPrefs } from './lib/prefs';
import { startLive } from './lib/stream';
import { initTheme } from './lib/theme';

const RELOADED_AT_KEY = 'sv.reloadedAt';

/**
 * A deploy replaced the hashed chunks this tab still references: reload once
 * to pick up the new build (at most once a minute, so a real outage cannot
 * cause a reload loop; the route's error view offers a manual reload then).
 */
window.addEventListener('vite:preloadError', (event) => {
  try {
    const last = Number(sessionStorage.getItem(RELOADED_AT_KEY) ?? 0);
    if (Date.now() - last < 60_000) return;
    sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now()));
  } catch {
    return;
  }
  event.preventDefault();
  window.location.reload();
});

initTheme();
initPrefs();
initNotify();
startLive();

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element');
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
