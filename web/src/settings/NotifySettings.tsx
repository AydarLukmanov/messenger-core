// The notification / install switches at the bottom of the left panel (notify.ts does the work).
import { canOfferInstall, installApp, setNotify, setPreview, setSound, useNotify } from './notify';
import './notify.css';

export function NotifySettings() {
  const n = useNotify();
  const blocked = n.perm === 'denied';
  const label = n.on ? 'On' : blocked ? 'Blocked' : 'Off';
  const title = n.why
    || (blocked ? 'Notifications are blocked for this site: allow them in the browser\'s site settings, then click here.'
      : n.on ? 'Desktop/phone notifications for new messages (not for muted or archived chats, nor the chat you are looking at). Click to turn off.'
        : 'Get a notification when a new message arrives while Messenger is open. Click to turn on (the browser will ask once).');
  return (
    <div className="ntf">
      <button type="button" className="nv" title={title} aria-pressed={n.on} aria-disabled={(!!n.why && !n.on) || undefined}
        onClick={() => { void setNotify(!n.on); }}>
        {n.on ? '🔔' : '🔕'} Notifications: {label}
      </button>
      {n.on && <>
        <button type="button" className="nv sub" aria-pressed={n.sound} title="Play a short sound with each notification" onClick={() => setSound(!n.sound)}>
          ♪ Sound: {n.sound ? 'On' : 'Off'}
        </button>
        <button type="button" className="nv sub" aria-pressed={n.preview} title="Show the sender and the message text in notifications (off: only &quot;New message&quot;, e.g. for a lock screen)" onClick={() => setPreview(!n.preview)}>
          ¶ Preview: {n.preview ? 'On' : 'Off'}
        </button>
      </>}
      {canOfferInstall() && (
        <button type="button" className="nv" title="Install Messenger as an app (own window, icon on the home screen / dock, badge with the unread count)" onClick={() => { void installApp(); }}>
          ⤓ Install app
        </button>
      )}
    </div>
  );
}
