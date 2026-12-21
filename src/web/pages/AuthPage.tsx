/**
 * /signin and /signup: one card in two modes. The form checks the server's
 * rules before sending, shows each problem under its field (or above the
 * button when it concerns the whole form, such as a wrong password or a rate
 * limit with its wait time) and moves focus to the first problem.
 *
 * ?next= names the page to open afterwards (same-origin paths only, see
 * safeNextPath); a visitor who is already signed in goes straight there.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, Redirect, useSearchParams } from 'wouter';
import type { AccountInfo, AppConfig } from '../../shared/types';
import css from '../components/account/Account.module.css';
import { PasswordField, TextField } from '../components/account/TextField';
import { IconUser } from '../components/icons';
import { Button, Loading, SeverityIcon, cx } from '../components/ui';
import { ApiError } from '../lib/api';
import { authErrorField, authErrorText, newPasswordProblem, signIn, signUp, USERNAME_MAX, usernameProblem } from '../lib/auth';
import { plural } from '../lib/format';
import { useDocumentTitle } from '../lib/hooks';
import { authHref, safeNextPath } from '../lib/links';
import { toast } from '../lib/notify';
import { readGuestConfig, useStore } from '../lib/store';

type Mode = 'signin' | 'signup';

/** Before the first bootstrap (or without one): the server's documented password bounds. */
const DEFAULT_PASSWORD = { minLength: 8, maxLength: 128 };

export default function AuthPage({ mode }: { mode: Mode }) {
  const account = useStore((s) => s.account);
  const boot = useStore((s) => s.boot);
  const [params] = useSearchParams();
  const next = safeNextPath(params.get('next'));
  useDocumentTitle(mode === 'signin' ? 'Sign in' : 'Create account');

  if (account?.user) return <Redirect to={next} replace />;
  // Until the first bootstrap says who this is; if it failed, the form still works (or explains the failure).
  if (account === null && boot !== 'error') return <Loading className="page-loading" />;
  return (
    <div className={cx('page', css.authPage)}>
      {mode === 'signup' && account !== null && !account.signupOpen ? (
        <SignUpClosed next={next} />
      ) : (
        <AuthForm key={mode} mode={mode} account={account} next={next} />
      )}
    </div>
  );
}

interface Problems {
  username?: string;
  password?: string;
  /** About the whole form: wrong credentials, rate limits, the server being unreachable. */
  form?: string;
}

type FocusTarget = 'username' | 'password' | 'form';

function guestCounts(config: AppConfig): string {
  return `${plural(config.watchlist.length, 'subnet')}, ${plural(config.wallets.length, 'wallet')}`;
}

function AuthForm({ mode, account, next }: { mode: Mode; account: AccountInfo | null; next: string }) {
  const signup = mode === 'signup';
  const bounds = account?.password ?? DEFAULT_PASSWORD;
  const signupOpen = account?.signupOpen ?? true;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  // The browser's own config, if the guest changed anything (read once: the checkbox label shows its size).
  const [guest] = useState<AppConfig | null>(() => (signup ? readGuestConfig() : null));
  const [importGuest, setImportGuest] = useState(true);
  const [problems, setProblems] = useState<Problems>({});
  const [pending, setPending] = useState(false);
  const [focus, setFocus] = useState<{ target: FocusTarget } | null>(null);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const formErrorRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // Runs after the problems are on screen (the form-level message only exists then).
  useEffect(() => {
    if (focus === null) return;
    if (focus.target === 'username') usernameRef.current?.focus();
    else if (focus.target === 'form') formErrorRef.current?.focus();
    else {
      passwordRef.current?.focus();
      passwordRef.current?.select();
    }
  }, [focus]);

  const check = (): Problems => {
    if (signup) {
      const u = usernameProblem(username);
      const p = newPasswordProblem(password, username, bounds);
      return { ...(u && { username: u }), ...(p && { password: p }) };
    }
    return {
      ...(username.trim() === '' && { username: 'Enter your username.' }),
      ...(password === '' && { password: 'Enter your password.' }),
    };
  };

  const fail = (found: Problems, target: FocusTarget): void => {
    setProblems(found);
    setFocus({ target });
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>): Promise<void> => {
    e.preventDefault();
    if (pending) return;
    const found = check();
    if (found.username || found.password) {
      fail(found, found.username ? 'username' : 'password');
      return;
    }
    setProblems({});
    setPending(true);
    const importing = signup && guest !== null && importGuest;
    try {
      if (signup) {
        const result = await signUp(username, password, { importGuest: importing });
        toast({
          tone: 'success',
          title: 'Account created',
          body: `You're signed in as ${result.user.username}. Your watchlist and settings are saved to your account now.`,
        });
      } else {
        const result = await signIn(username, password);
        toast({ tone: 'success', title: `Signed in as ${result.user.username}` });
      }
      // Signed in: the page redirects to `next` (the store now has the user).
    } catch (err) {
      setPending(false);
      const field = authErrorField(err);
      const text = authErrorText(err);
      if (field) {
        fail({ [field]: text }, field);
        return;
      }
      // A 400 that is about neither field is about the imported config (it failed the server's checks).
      const configRefused = importing && err instanceof ApiError && err.status === 400;
      const form = configRefused ? `${text} Clear "Bring this browser's watchlist and settings" to start with the default setup.` : text;
      // Wrong credentials: the password is what people retype.
      fail({ form }, err instanceof ApiError && err.status === 401 ? 'password' : 'form');
    }
  };

  return (
    <section className={css.authCard} aria-labelledby={titleId}>
      <header className={css.authHead}>
        <span className={css.authMark} aria-hidden="true">
          <IconUser size={20} />
        </span>
        <h1 id={titleId} className={css.authTitle}>
          {signup ? 'Create an account' : 'Sign in'}
        </h1>
        <p className={css.authSub}>
          {signup
            ? 'Keep your watchlist and settings on any device, and get alerts in the app, on Telegram or on Discord. No email needed.'
            : 'Your watchlist, settings and alerts follow you to any device you sign in on.'}
        </p>
      </header>

      <form className={css.form} method="post" noValidate onSubmit={(e) => void onSubmit(e)}>
        <TextField
          ref={usernameRef}
          label="Username"
          name="username"
          autoComplete="username"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          required
          maxLength={signup ? USERNAME_MAX : undefined}
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
            if (problems.username) setProblems((p) => ({ ...p, username: undefined }));
          }}
          error={problems.username}
          hint={signup ? '3 to 32 letters, digits, "_", "." or "-".' : undefined}
        />
        <PasswordField
          ref={passwordRef}
          label="Password"
          name="password"
          autoComplete={signup ? 'new-password' : 'current-password'}
          required
          maxLength={bounds.maxLength}
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            if (problems.password) setProblems((p) => ({ ...p, password: undefined }));
          }}
          error={problems.password}
          hint={
            signup ? `At least ${bounds.minLength} characters. There is no password reset, so keep it in a password manager.` : undefined
          }
        />

        {signup && guest !== null && (
          <label className={css.check}>
            <input type="checkbox" checked={importGuest} onChange={(e) => setImportGuest(e.target.checked)} />
            <span className={css.checkText}>
              <span>
                Bring this browser&apos;s watchlist and settings ({guestCounts(guest)})
              </span>
              <span className={css.checkHint}>Otherwise the account starts with the default setup. This browser keeps its copy either way.</span>
            </span>
          </label>
        )}

        {problems.form && (
          <div ref={formErrorRef} className={css.formError} role="alert" tabIndex={-1}>
            <SeverityIcon severity="error" />
            <span>{problems.form}</span>
          </div>
        )}

        <Button type="submit" variant="primary" className={css.submit} loading={pending}>
          {signup ? 'Create account' : 'Sign in'}
        </Button>
      </form>

      <footer className={css.authFoot}>
        {signup ? (
          <p>
            Already have an account? <Link href={authHref('signin', next)}>Sign in</Link>
          </p>
        ) : signupOpen ? (
          <p>
            New here? <Link href={authHref('signup', next)}>Create an account</Link>
          </p>
        ) : (
          <p>Sign-up is closed on this server.</p>
        )}
        <Link href={next}>Continue as a guest</Link>
      </footer>
    </section>
  );
}

function SignUpClosed({ next }: { next: string }) {
  const titleId = useId();
  return (
    <section className={css.authCard} aria-labelledby={titleId}>
      <header className={css.authHead}>
        <span className={css.authMark} aria-hidden="true">
          <IconUser size={20} />
        </span>
        <h1 id={titleId} className={css.authTitle}>
          Create an account
        </h1>
      </header>
      <div className={css.closed}>
        <p>Sign-up is closed on this server.</p>
        <p className={css.authSub}>You can keep browsing as a guest: your watchlist and settings stay in this browser.</p>
      </div>
      <div className="cluster">
        <Link href={authHref('signin', next)} className="btn btn-primary">
          Sign in
        </Link>
        <Link href={next} className="btn btn-secondary">
          Continue as a guest
        </Link>
      </div>
    </section>
  );
}
