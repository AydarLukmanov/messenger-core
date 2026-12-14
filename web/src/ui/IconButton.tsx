import { forwardRef } from 'react';

type Props = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> & {
  /** What it does, for screen readers and (by default) the tooltip. */
  label: string;
  /** A keyboard shortcut shown in the tooltip, e.g. "Esc". */
  shortcut?: string;
};

/** A small button showing just an icon, always with a tooltip and an accessible name. */
export const IconButton = forwardRef<HTMLButtonElement, Props>(function IconButton({ label, shortcut, title, className, children, ...rest }, ref) {
  return (
    <button ref={ref} type="button" className={'ui-ib' + (className ? ' ' + className : '')} aria-label={label}
      title={title ?? (shortcut ? `${label} (${shortcut})` : label)} {...rest}>{children}</button>
  );
});
