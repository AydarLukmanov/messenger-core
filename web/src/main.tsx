import 'virtual:messenger-plugins';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ErrorBoundary, installChunkRecovery } from './core/chunkRecovery';
import { startKeyboard } from './phone/keyboard';
import { startNotify } from './settings/notify';
import { startRouter } from './core/router';
import { applyStartView } from './core/prefs';
import { connectEvents } from './core/store';
import { startOutbox } from './connection/outbox';
import './styles.css';
import './css/mobile.css';
import './css/polish.css'; // visual QA fixes (alignment / overflow)
import { startGestures } from './phone/gestures';

installChunkRecovery();
// 12-hour clocks ("02:36 AM") need a wider time column in the Stream and Activity lists
if (/[AP]M|[ap]\.?m/.test(new Date(2020, 0, 1, 14).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))) document.documentElement.style.setProperty('--tm-w', '62px');
startKeyboard();
startGestures();
connectEvents();
startOutbox(); // messages typed while offline (outbox.ts)
applyStartView();
startRouter();
startNotify();
createRoot(document.getElementById('root')!).render(<ErrorBoundary scope="app"><App /></ErrorBoundary>);
