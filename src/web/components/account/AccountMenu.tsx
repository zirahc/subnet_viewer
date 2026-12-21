/**
 * The account control at the right end of the top bar. Guests get a "Sign in"
 * link (an icon on phones) that returns to the current page; a signed-in user
 * gets a menu button (initial avatar, plus the username on wider screens) with
 * "Signed in as …", Settings and Sign out.
 *
 * Keyboard: Enter, Space or ArrowDown opens the menu on its first item (ArrowUp
 * on the last); arrows, Home and End move between items; Escape closes it and
 * returns focus to the button; Tab closes it and moves on.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import type { PublicUser } from '../../../shared/types';
import { errorMessage } from '../../lib/api';
import { signOut } from '../../lib/auth';
import { useDismiss } from '../../lib/hooks';
import { authHref, routes } from '../../lib/links';
import { toast } from '../../lib/notify';
import { selectUser, useStore } from '../../lib/store';
import { IconChevronDown, IconLogOut, IconSliders, IconUser } from '../icons';
import { Spinner, cx } from '../ui';
import css from './Account.module.css';

/** The first letter or digit of the name, for the avatar. */
export function initialOf(username: string): string {
  const m = /[\p{L}\p{N}]/u.exec(username);
  return (m ? m[0] : '?').toUpperCase();
}

export function AccountControl() {
  const account = useStore((s) => s.account);
  const user = useStore(selectUser);
  const [path] = useLocation();
  const search = useSearch();
  const signInLink = useRef<HTMLAnchorElement>(null);
  // Set by the menu's Sign out: the menu disappears, so focus goes to the Sign in link that replaces it.
  const focusSignIn = useRef(false);

  useEffect(() => {
    if (user === null && focusSignIn.current) {
      focusSignIn.current = false;
      signInLink.current?.focus();
    }
  }, [user]);

  // Nothing until the first bootstrap says who this is (avoids a flash of "Sign in" for a signed-in user).
  if (account === null) return null;
  if (user !== null) return <UserMenu user={user} focusSignIn={focusSignIn} />;
  // The sign-in pages have their own links.
  if (path === routes.signIn || path === routes.signUp) return null;
  return (
    <Link ref={signInLink} href={authHref('signin', search ? `${path}?${search}` : path)} className={cx('btn btn-secondary', css.signIn)} aria-label="Sign in">
      <IconUser />
      <span className={css.signInText}>Sign in</span>
    </Link>
  );
}

function UserMenu({ user, focusSignIn }: { user: PublicUser; focusSignIn: RefObject<boolean> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // Which item gets focus when the menu opens (0 = first, -1 = last).
  const openAt = useRef(0);
  const menuId = useId();
  const buttonId = useId();
  const initial = initialOf(user.username);

  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };

  // Escape or a press outside; Escape from inside the menu hands focus back to the button.
  useDismiss(wrap, () => close(wrap.current?.contains(document.activeElement) ?? false), open);

  useEffect(() => {
    if (!open) return;
    const items = menuItems(list.current);
    items.at(openAt.current)?.focus();
  }, [open]);

  const openMenu = (at: number): void => {
    openAt.current = at;
    setOpen(true);
  };

  const onButtonKey = (e: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openMenu(e.key === 'ArrowDown' ? 0 : -1);
    }
  };

  const onMenuKey = (e: ReactKeyboardEvent<HTMLUListElement>): void => {
    const items = menuItems(list.current);
    const at = items.indexOf(document.activeElement as HTMLElement);
    let target: number | null = null;
    if (e.key === 'ArrowDown') target = (at + 1) % items.length;
    else if (e.key === 'ArrowUp') target = (at - 1 + items.length) % items.length;
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = items.length - 1;
    else if (e.key === 'Tab') setOpen(false);
    if (target !== null) {
      e.preventDefault();
      items[target]?.focus();
    }
  };

  const onSignOut = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    // Set before the call: the store switches to the guest (and this menu goes away) before signOut() returns.
    focusSignIn.current = true;
    try {
      await signOut();
      toast({ tone: 'info', title: 'Signed out', body: "You're browsing as a guest now." });
    } catch (e) {
      focusSignIn.current = false;
      setBusy(false);
      toast({ tone: 'error', title: 'Could not sign out', body: errorMessage(e) });
      close(true);
    }
  };

  return (
    <div className={css.control} ref={wrap}>
      <button
        ref={button}
        id={buttonId}
        type="button"
        className={css.accountButton}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Account: ${user.username}`}
        onClick={() => (open ? setOpen(false) : openMenu(0))}
        onKeyDown={onButtonKey}
      >
        <span className={css.avatar} aria-hidden="true">
          {initial}
        </span>
        <span className={css.accountName} aria-hidden="true">
          {user.username}
        </span>
        <IconChevronDown size={14} className={css.chevron} />
      </button>
      {open && (
        <div className={css.popover}>
          <div className={css.popoverHead}>
            <span className={cx(css.avatar, css.avatarLarge)} aria-hidden="true">
              {initial}
            </span>
            <span className={css.popoverWho}>
              <span className={css.popoverLabel}>Signed in as</span>
              <span className={css.popoverName}>{user.username}</span>
            </span>
          </div>
          <ul ref={list} id={menuId} className={css.menuList} role="menu" aria-labelledby={buttonId} onKeyDown={onMenuKey}>
            <li role="none">
              <Link href={routes.settings} role="menuitem" tabIndex={-1} className={css.menuItem} onClick={() => setOpen(false)}>
                <IconSliders />
                Settings
              </Link>
            </li>
            <li role="none">
              <button type="button" role="menuitem" tabIndex={-1} className={css.menuItem} aria-disabled={busy || undefined} onClick={() => void onSignOut()}>
                {busy ? <Spinner size={16} /> : <IconLogOut />}
                Sign out
              </button>
            </li>
          </ul>
        </div>
      )}
    </div>
  );
}

function menuItems(list: HTMLUListElement | null): HTMLElement[] {
  return list ? Array.from(list.querySelectorAll<HTMLElement>('[role="menuitem"]')) : [];
}
