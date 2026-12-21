/**
 * Settings → Account. A signed-in user sees who they are, can change the
 * password, sign out or delete the account (after confirming with the
 * password). A guest learns where their setup lives and gets the way in.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link } from 'wouter';
import type { AccountInfo, PublicUser } from '../../../shared/types';
import { ApiError, errorMessage } from '../../lib/api';
import { authErrorText, changePassword, deleteAccount, newPasswordProblem, signOut } from '../../lib/auth';
import { fmtDate } from '../../lib/format';
import { authHref, routes } from '../../lib/links';
import { toast } from '../../lib/notify';
import { isSessionLost, noteAuthError, useStore } from '../../lib/store';
import { IconLogOut, IconTrash } from '../icons';
import { Button, Card, Dialog, Loading, SeverityIcon, cx } from '../ui';
import css from './Account.module.css';
import { initialOf } from './AccountMenu';
import { PasswordField } from './TextField';

export function AccountCard() {
  const account = useStore((s) => s.account);
  // Set when this card signs the user out or deletes the account: focus then moves to the guest view's first link.
  const toGuest = useRef(false);
  if (account === null) {
    return (
      <Card title="Account">
        <Loading />
      </Card>
    );
  }
  return account.user ? <UserAccount user={account.user} account={account} toGuest={toGuest} /> : <GuestAccount account={account} toGuest={toGuest} />;
}

function GuestAccount({ account, toGuest }: { account: AccountInfo; toGuest: { current: boolean } }) {
  const first = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (!toGuest.current) return;
    toGuest.current = false;
    first.current?.focus();
  }, [toGuest]);
  return (
    <Card title="Account">
      <div className={css.accountBody}>
        <p>You&apos;re browsing as a guest. Your watchlist and settings are saved in this browser only.</p>
        <p className="t-muted t-small">
          With an account they follow you to any device, and alerts run on the server for you: in the app, on Telegram or on Discord.
        </p>
        <div className={css.actions}>
          {account.signupOpen && (
            <Link ref={first} href={authHref('signup', routes.settings)} className="btn btn-primary">
              Create account
            </Link>
          )}
          <Link ref={account.signupOpen ? undefined : first} href={authHref('signin', routes.settings)} className="btn btn-secondary">
            Sign in
          </Link>
        </div>
        {!account.signupOpen && <p className="t-muted t-small">Sign-up is closed on this server.</p>}
      </div>
    </Card>
  );
}

function UserAccount({ user, account, toGuest }: { user: PublicUser; account: AccountInfo; toGuest: { current: boolean } }) {
  const [signingOut, setSigningOut] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const onSignOut = async (): Promise<void> => {
    setSigningOut(true);
    toGuest.current = true;
    try {
      await signOut();
      toast({ tone: 'info', title: 'Signed out', body: "You're browsing as a guest now." });
    } catch (e) {
      toGuest.current = false;
      setSigningOut(false);
      toast({ tone: 'error', title: 'Could not sign out', body: errorMessage(e) });
    }
  };

  return (
    <Card title="Account" subtitle="Your watchlist, settings, alerts and channels are saved to this account.">
      <div className={css.accountBody}>
        <div className={css.who}>
          <span className={cx(css.avatar, css.avatarLarge)} aria-hidden="true">
            {initialOf(user.username)}
          </span>
          <div className={css.whoText}>
            <span className={css.whoName}>{user.username}</span>
            <span className={css.whoMeta}>Member since {fmtDate(user.createdAt)}</span>
          </div>
        </div>

        <PasswordSection user={user} account={account} />

        <div className={css.section}>
          <div className={css.spread}>
            <Button icon={<IconLogOut />} loading={signingOut} onClick={() => void onSignOut()}>
              Sign out
            </Button>
            <Button variant="danger" icon={<IconTrash />} onClick={() => setDeleting(true)}>
              Delete account
            </Button>
          </div>
        </div>
      </div>
      <DeleteAccountDialog open={deleting} onClose={() => setDeleting(false)} toGuest={toGuest} />
    </Card>
  );
}

interface PasswordProblems {
  current?: string;
  next?: string;
  form?: string;
}

/** Puts a server answer on the field it is about ("current password is wrong", "new password must be …"). */
function passwordProblems(e: unknown): PasswordProblems {
  const text = authErrorText(e);
  if (e instanceof ApiError && (e.status === 400 || e.status === 403)) {
    const m = e.message.toLowerCase();
    if (m.includes('current password')) return { current: text };
    if (m.includes('new password')) return { next: text };
  }
  return { form: text };
}

function PasswordSection({ user, account }: { user: PublicUser; account: AccountInfo }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [problems, setProblems] = useState<PasswordProblems>({});
  const [pending, setPending] = useState(false);
  const currentRef = useRef<HTMLInputElement>(null);
  const nextRef = useRef<HTMLInputElement>(null);
  const formErrorRef = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  // Closing the form puts focus back on the "Change password" button, which only exists again after the render.
  const focusToggle = useRef(false);
  const [focus, setFocus] = useState<{ target: 'current' | 'next' | 'form' } | null>(null);
  const formId = useId();

  useEffect(() => {
    if (focus === null) return;
    const el = focus.target === 'current' ? currentRef.current : focus.target === 'next' ? nextRef.current : formErrorRef.current;
    el?.focus();
  }, [focus]);

  useEffect(() => {
    if (open || !focusToggle.current) return;
    focusToggle.current = false;
    toggle.current?.focus();
  }, [open]);

  const collapse = (): void => {
    setCurrent('');
    setNext('');
    setProblems({});
    setOpen(false);
    focusToggle.current = true;
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (pending) return;
    const found: PasswordProblems = {};
    if (current === '') found.current = 'Enter your current password.';
    const nextProblem = newPasswordProblem(next, user.username, account.password);
    if (nextProblem) found.next = nextProblem;
    if (found.current || found.next) {
      setProblems(found);
      setFocus({ target: found.current ? 'current' : 'next' });
      return;
    }
    setProblems({});
    setPending(true);
    try {
      await changePassword(current, next);
      collapse();
      toast({ tone: 'success', title: 'Password changed', body: 'Your other devices were signed out. This one stays signed in.' });
    } catch (err) {
      noteAuthError(err);
      const found = isSessionLost(err) ? { form: 'You were signed out, so the password was not changed. Sign in again first.' } : passwordProblems(err);
      setProblems(found);
      setFocus({ target: found.current ? 'current' : found.next ? 'next' : 'form' });
    } finally {
      setPending(false);
    }
  };

  return (
    <div className={css.section}>
      <div className={css.spread}>
        <h3 className={css.sectionTitle} id={`${formId}-title`}>
          Password
        </h3>
        {!open && (
          <Button
            ref={toggle}
            size="sm"
            onClick={() => {
              setOpen(true);
              setFocus({ target: 'current' });
            }}
          >
            Change password
          </Button>
        )}
      </div>
      {open && (
        <form id={formId} className={css.form} noValidate onSubmit={(e) => void onSubmit(e)} aria-labelledby={`${formId}-title`}>
          {/* Lets password managers file the new password under the right account. */}
          <input type="text" name="username" autoComplete="username" value={user.username} readOnly hidden />
          <div className={css.fields}>
            <PasswordField
              ref={currentRef}
              label="Current password"
              name="current-password"
              autoComplete="current-password"
              inputSize="md"
              required
              value={current}
              onChange={(e) => {
                setCurrent(e.target.value);
                if (problems.current) setProblems((p) => ({ ...p, current: undefined }));
              }}
              error={problems.current}
            />
            <PasswordField
              ref={nextRef}
              label="New password"
              name="new-password"
              autoComplete="new-password"
              inputSize="md"
              required
              maxLength={account.password.maxLength}
              value={next}
              onChange={(e) => {
                setNext(e.target.value);
                if (problems.next) setProblems((p) => ({ ...p, next: undefined }));
              }}
              error={problems.next}
              hint={`At least ${account.password.minLength} characters.`}
            />
          </div>
          {problems.form && (
            <div ref={formErrorRef} className={css.formError} role="alert" tabIndex={-1}>
              <SeverityIcon severity="error" />
              <span>{problems.form}</span>
            </div>
          )}
          <p className="t-muted t-small">Changing it signs out your other devices.</p>
          <div className={css.actions}>
            <Button type="submit" variant="primary" loading={pending}>
              Change password
            </Button>
            <Button variant="ghost" disabled={pending} onClick={collapse}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function DeleteAccountDialog({ open, onClose, toGuest }: { open: boolean; onClose: () => void; toGuest: { current: boolean } }) {
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const formId = useId();

  const close = (): void => {
    if (pending) return;
    setPassword('');
    setProblem(null);
    onClose();
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (pending) return;
    if (password === '') {
      setProblem('Enter your password to confirm.');
      input.current?.focus();
      return;
    }
    setProblem(null);
    setPending(true);
    toGuest.current = true;
    try {
      await deleteAccount(password);
      toast({ tone: 'success', title: 'Account deleted', body: "You're browsing as a guest now." });
    } catch (err) {
      toGuest.current = false;
      noteAuthError(err);
      setPending(false);
      setProblem(isSessionLost(err) ? 'You were signed out, so nothing was deleted. Sign in again first.' : authErrorText(err));
      input.current?.focus();
      input.current?.select();
    }
  };

  return (
    <Dialog
      open={open}
      onClose={close}
      size="sm"
      className={css.dialog}
      title="Delete your account?"
      description="This deletes the account for good: its watchlist, settings, alerts and Telegram and Discord channels. This browser's own guest setup is not affected."
      initialFocus={input}
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={pending}>
            Cancel
          </Button>
          <Button type="submit" form={formId} variant="danger" icon={<IconTrash />} loading={pending}>
            Delete account
          </Button>
        </>
      }
    >
      <form id={formId} className={css.form} noValidate onSubmit={(e) => void onSubmit(e)}>
        <PasswordField
          ref={input}
          label="Password"
          name="password"
          autoComplete="current-password"
          inputSize="md"
          required
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            if (problem) setProblem(null);
          }}
          error={problem}
        />
      </form>
    </Dialog>
  );
}
