// Esc for the app's own overlays (photo viewer, Settings, chat info, new chat, select mode, Go to…, account
// cards), on the same stack as the UI kit's dialogs and menus (ui/layers.ts): only the topmost open layer gets
// Esc, so layers underneath (and ChatView / App's own Esc handling) don't also react.
import { layerOpen, pushLayer } from '../ui/layers';

/** Registers an open layer's Esc action (return false to let the key go on, e.g. to the layer's own text box);
 * returns the unregister, for an effect's cleanup. */
export function onEscape(fn: () => void | false): () => void {
  return pushLayer({ el: () => null, close: fn, trap: false, restore: false });
}

/** Some layer (dialog, menu, viewer, select mode) is open. */
export { layerOpen };
