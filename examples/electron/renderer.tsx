import { mountDesktop } from '../desktop/renderer.js';
import type { DesktopHost } from '../desktop/host.js';
declare global { interface Window { readonly desktopHost: DesktopHost } }
await mountDesktop(window.desktopHost, 'Electron');
