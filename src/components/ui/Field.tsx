import { forwardRef, useState, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';

const base =
  'w-full rounded-md border border-line bg-bg px-3 text-sm text-fg placeholder:text-muted/70 transition-colors focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25 disabled:opacity-60';

interface FieldProps {
  label: string;
  hint?: string;
  error?: string | null;
  children: ReactNode;
}

export function Field({ label, hint, error, children }: FieldProps) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium">{label}</span>
      {children}
      {error ? (
        <span className="mt-1.5 block text-xs text-danger">{error}</span>
      ) : hint ? (
        <span className="mt-1.5 block text-xs text-muted">{hint}</span>
      ) : null}
    </label>
  );
}

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function TextInput(
  { className = '', ...rest }, ref,
) {
  return <input ref={ref} className={`${base} h-10 ${className}`} {...rest} />;
});

export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function TextArea(
  { className = '', ...rest }, ref,
) {
  return <textarea ref={ref} className={`${base} min-h-[84px] resize-y py-2.5 ${className}`} {...rest} />;
});

interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> { children: ReactNode; }
export function Select({ className = '', children, ...rest }: SelectProps) {
  return <select className={`${base} h-10 ${className}`} {...rest}>{children}</select>;
}

/** Click-to-edit text. Commits on Enter/blur, cancels on Escape. */
interface InlineProps {
  value: string;
  onCommit: (next: string) => void;
  editable: boolean;
  className?: string;
  placeholder?: string;
  maxLength?: number;
  multiline?: boolean;
  label: string;
}

export function InlineEdit({ value, onCommit, editable, className = '', placeholder, maxLength, label }: InlineProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const editing = draft !== null;

  if (!editable) {
    return <span className={className}>{value || placeholder}</span>;
  }
  if (!editing) {
    return (
      <button
        type="button"
        aria-label={`Edit ${label}`}
        onClick={() => setDraft(value)}
        className={`-mx-1.5 max-w-full rounded-md px-1.5 text-left transition-colors hover:bg-sunken ${className} ${!value ? 'text-muted' : ''}`}
      >
        {value || placeholder}
      </button>
    );
  }
  const commit = () => {
    const next = (draft ?? '').trim();
    setDraft(null);
    if (next !== value.trim()) onCommit(next);
  };
  return (
    <input
      autoFocus
      aria-label={label}
      value={draft ?? ''}
      maxLength={maxLength}
      placeholder={placeholder}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') setDraft(null);
      }}
      className={`-mx-1.5 w-full rounded-md border border-accent bg-surface px-1.5 outline-none ring-2 ring-accent/20 ${className}`}
    />
  );
}
