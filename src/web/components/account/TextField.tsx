/**
 * Labelled text inputs for the account forms. Unlike <Field> (which wraps the
 * control in its <label>), the hint or error sits outside the label and is
 * tied to the input with aria-describedby, so a screen reader reads the
 * label as the name and the error as the description.
 */
import { useId, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { IconEye, IconEyeOff } from '../icons';
import { cx } from '../ui';
import css from './Account.module.css';

export interface TextFieldProps extends Omit<ComponentProps<'input'>, 'id'> {
  label: ReactNode;
  hint?: ReactNode;
  /** Shown under the input (role=alert) and marks the input invalid. */
  error?: string | null;
  /** A control inside the right end of the input (the show-password button). */
  trailing?: ReactNode;
  /** 'lg' (40px) for the sign-in card; 'md' keeps the app's control height. Both are 44px on phones. */
  inputSize?: 'md' | 'lg';
  /** Classes for the wrapper. */
  fieldClassName?: string;
}

export function TextField({ label, hint, error, trailing, inputSize = 'lg', fieldClassName, className, ...rest }: TextFieldProps) {
  const id = useId();
  const noteId = `${id}-note`;
  const note = error || hint;
  const input = (
    <input
      id={id}
      className={cx('input', inputSize === 'lg' ? css.input : css.inputMd, trailing !== undefined && css.withReveal, error && 'is-invalid', className)}
      aria-invalid={error ? true : undefined}
      aria-describedby={note ? noteId : undefined}
      {...rest}
    />
  );
  return (
    <div className={cx('field', fieldClassName)}>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {trailing !== undefined ? (
        <span className="input-wrap">
          {input}
          <span className="input-trailing">{trailing}</span>
        </span>
      ) : (
        input
      )}
      {error ? (
        <span id={noteId} className="field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span id={noteId} className="field-hint">
          {hint}
        </span>
      ) : null}
    </div>
  );
}

/** A password input with a "Show password" toggle button (aria-pressed) inside its right end. */
export function PasswordField(props: Omit<TextFieldProps, 'type' | 'trailing'>) {
  const [shown, setShown] = useState(false);
  return (
    <TextField
      {...props}
      type={shown ? 'text' : 'password'}
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      trailing={
        <button
          type="button"
          className={css.reveal}
          aria-label="Show password"
          aria-pressed={shown}
          title={shown ? 'Hide password' : 'Show password'}
          onClick={() => setShown((s) => !s)}
        >
          {shown ? <IconEyeOff size={16} /> : <IconEye size={16} />}
        </button>
      }
    />
  );
}
