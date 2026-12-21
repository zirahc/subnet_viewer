/**
 * Notices for guests: a slim line under a page header (where their setup is
 * saved) and the call to action of pages that need an account. Signed-in users
 * (and everyone before the first bootstrap) see nothing.
 */
import { useId } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { authHref } from '../../lib/links';
import { selectIsGuest, useStore } from '../../lib/store';
import { IconLock } from '../icons';
import { cx } from '../ui';
import css from './Account.module.css';

/** The current page (path and query), for ?next=. */
function useHere(): string {
  const [path] = useLocation();
  const search = useSearch();
  return search ? `${path}?${search}` : path;
}

/** "Saved in this browser · Sign in to sync across devices" (`link={false}` leaves out the sign-in link). */
export function GuestNotice({ text = 'Saved in this browser', link = true, className }: { text?: string; link?: boolean; className?: string }) {
  const guest = useStore(selectIsGuest);
  const here = useHere();
  if (!guest) return null;
  return (
    <p className={cx(css.guestNotice, className)}>
      <span>{text}</span>
      {link && (
        <>
          <span className={css.dot} aria-hidden="true">
            ·
          </span>
          <Link href={authHref('signin', here)}>Sign in to sync across devices</Link>
        </>
      )}
    </p>
  );
}

/** A call to action for guests on pages that need an account (Alerts). */
export function GuestCta({ title, children }: { title: ReactNode; children: ReactNode }) {
  const signupOpen = useStore((s) => s.account?.signupOpen ?? false);
  const here = useHere();
  const titleId = useId();
  return (
    <section className={css.cta} aria-labelledby={titleId}>
      <span className={css.ctaIcon} aria-hidden="true">
        <IconLock size={20} />
      </span>
      <div className={css.ctaText}>
        <h2 id={titleId} className={css.ctaTitle}>
          {title}
        </h2>
        <p className={css.ctaBody}>{children}</p>
      </div>
      <div className={css.ctaActions}>
        {signupOpen && (
          <Link href={authHref('signup', here)} className="btn btn-primary">
            Create account
          </Link>
        )}
        <Link href={authHref('signin', here)} className={cx('btn', signupOpen ? 'btn-secondary' : 'btn-primary')}>
          Sign in
        </Link>
      </div>
    </section>
  );
}
