'use client';

import Link from 'next/link';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import { Children, cloneElement, isValidElement, useId } from 'react';
import { CaretRight } from '@phosphor-icons/react';

import { formatIDR } from '@/lib/format';
import { useT } from '@/lib/locale-context';
import { useKeyboardOpen } from '@/lib/use-keyboard';

function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

/* ---------- Button ---------- */
type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

const BUTTON_STYLES: Record<ButtonVariant, string> = {
  primary: 'bg-[color:var(--brand-pill)] text-on-brand hover:bg-brand-800 disabled:bg-brand-300',
  secondary: 'surface-elevated border border-app hover:bg-brand-50 disabled:opacity-60',
  ghost: 'text-brand-700 hover:bg-brand-50 disabled:opacity-60',
  danger: 'bg-red-600 text-white hover:bg-red-700 disabled:opacity-60',
};

export function Button({
  variant = 'primary',
  loading,
  className,
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; loading?: boolean }) {
  return (
    <button
      {...rest}
      disabled={disabled || loading}
      className={cx(
        'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold',
        'transition-[background,transform] active:translate-y-px disabled:cursor-not-allowed',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600',
        BUTTON_STYLES[variant],
        className,
      )}
    >
      {loading && <Spinner size={16} />}
      {children}
    </button>
  );
}

export function LinkButton({
  href,
  variant = 'primary',
  className,
  children,
}: {
  href: string;
  variant?: ButtonVariant;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className={cx(
        'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-semibold transition-colors',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600',
        BUTTON_STYLES[variant],
        className,
      )}
    >
      {children}
    </Link>
  );
}

/* ---------- Field + Input ---------- */
/**
 * A labelled form row.
 *
 * `htmlFor` was optional and most callers omitted it, so the `<label>` pointed at nothing:
 * tapping the label did not focus the field, and a screen reader announced the control
 * without its name. Measured while writing the reward-catalogue screen — 396 `<Field>`
 * uses in apps/web, and the association only ever happened when somebody remembered.
 *
 * So it happens by default now. When no `htmlFor` is given and the child is a single
 * element with no id of its own, the generated id is put on both. An explicit `htmlFor`
 * still wins, and anything else (a fragment, several children, a child that already has an
 * id) is left exactly as it was — this must not start renaming controls that already work.
 */
/** Elements a `<label htmlFor>` can actually name. Anything else needs a labelled group. */
const LABELLABLE_TAGS = new Set([
  'input',
  'select',
  'textarea',
  'button',
  'meter',
  'output',
  'progress',
]);

export function Field({
  label,
  htmlFor,
  hint,
  error,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  const generatedId = useId();
  const labelId = `${generatedId}-label`;
  const only = Children.count(children) === 1 ? Children.only(children) : null;
  /*
   * A plain `<div>` has no id either, so "no id yet" was not enough to decide that giving
   * it one would make the label work: `htmlFor` only names a labellable element. A native
   * tag outside that set gets the group treatment below instead; a COMPONENT is assumed to
   * forward to a control, which is what every `<Input>`/`<select>` caller here does.
   */
  const labellable =
    isValidElement(only) &&
    (typeof only.type !== 'string' || LABELLABLE_TAGS.has(only.type as string));
  const adoptable =
    !htmlFor && labellable && isValidElement<{ id?: string }>(only) && only.props.id === undefined;
  const fieldId = htmlFor ?? (adoptable ? generatedId : undefined);

  /*
   * CA-3-65 — a `<label htmlFor>` pointing at an id that does not exist names NOTHING.
   *
   * Four call sites passed one, and in every case the thing being labelled was not a form
   * control at all but a row of buttons: payment type, expense category, subscription
   * quantity, delivery frequency. A screen reader announced the group as unnamed, so the
   * only way to know what those buttons were choosing was to see them.
   *
   * `htmlFor` cannot label a `<div>`, so the fix is not a better id — it is
   * `aria-labelledby` on a labelled GROUP. Handled here rather than at each call site so
   * the next Field wrapping a button row is named without anybody remembering to.
   *
   * `role` is only set when the child has none: a caller that has already said
   * `role="radiogroup"` means it, and a `group` on top would be wrong.
   */
  const labelledGroup =
    !fieldId && !labellable && isValidElement<{ 'aria-labelledby'?: string; role?: string }>(only);
  const control = adoptable
    ? cloneElement(only as React.ReactElement<{ id?: string }>, { id: generatedId })
    : labelledGroup
      ? cloneElement(only as React.ReactElement<{ 'aria-labelledby'?: string; role?: string }>, {
          'aria-labelledby': labelId,
          role: (only as React.ReactElement<{ role?: string }>).props.role ?? 'group',
        })
      : children;

  return (
    <div className="flex flex-col gap-1.5">
      <label id={labelId} htmlFor={fieldId} className="text-sm font-medium">
        {label}
      </label>
      {control}
      {hint && !error && <p className="text-xs text-muted">{hint}</p>}
      {error && (
        <p className="text-xs font-medium text-[color:var(--danger)]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...rest}
      className={cx(
        'surface-elevated w-full min-w-0 rounded-lg border border-app px-3.5 py-2.5 text-sm',
        'placeholder:text-[color:var(--text-muted)]',
        'focus:outline focus:outline-2 focus:outline-offset-0 focus:outline-brand-600',
        className,
      )}
    />
  );
}

/* ---------- Card ---------- */
export function Card({
  className,
  children,
  elevated = true,
  testId,
}: {
  className?: string;
  children: ReactNode;
  elevated?: boolean;
  /** For the rare element a test must find by identity rather than by its changing text. */
  testId?: string;
}) {
  return (
    <div
      className={cx('surface rounded-2xl border border-app', elevated && 'shadow-card', className)}
      data-testid={testId}
    >
      {children}
    </div>
  );
}

/* ---------- Chip / Pill ---------- */
type ChipTone = 'tint' | 'ink' | 'outline' | 'amber' | 'success';

const CHIP_STYLES: Record<ChipTone, string> = {
  tint: 'bg-brand-50 text-brand-800',
  ink: 'bg-[color:var(--text)] text-[color:var(--surface)]',
  outline: 'border border-app text-muted',
  amber: 'bg-[color:var(--warning-bg)] text-[color:var(--warning)]',
  success: 'bg-[color:var(--success-bg)] text-[color:var(--success)]',
};

export function Chip({
  tone = 'tint',
  className,
  children,
}: {
  tone?: ChipTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-bold',
        CHIP_STYLES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

/* ---------- IconButton ---------- */
export function IconButton({
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      {...rest}
      className={cx(
        'inline-flex h-11 w-11 items-center justify-center rounded-full transition-[background,transform]',
        'hover:bg-brand-50 active:scale-90 disabled:opacity-50',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600',
        className,
      )}
    >
      {children}
    </button>
  );
}

/* ---------- SectionHeader ---------- */
export function SectionHeader({
  title,
  subtitle,
  action,
  className,
}: {
  /** A node, so a detail screen can make the name it is about a link (flow PR-2b). */
  title: ReactNode;
  subtitle?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-3 sm:flex-nowrap', className)}>
      <div>
        <h2 className="text-xl font-extrabold tracking-tight sm:text-2xl">{title}</h2>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      </div>
      {action}
    </div>
  );
}

/* ---------- RadioCard ---------- (selectable option — checkout address/payment) */
export function RadioCard({
  selected,
  onSelect,
  className,
  children,
}: {
  selected: boolean;
  onSelect?: () => void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={cx(
        'flex w-full items-start gap-3 rounded-2xl border-2 p-4 text-left transition-colors',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600',
        selected ? 'border-brand-600 bg-brand-50' : 'border-app hover:border-brand-400',
        className,
      )}
    >
      {children}
    </button>
  );
}

/* ---------- MemberPrice ---------- (teal member-price chip on cards / PDP) */
/**
 * A1. No `whitespace-nowrap`. On a 320px screen the product grid gives each card a 136px
 * box — 104px of content inside `p-4` — and this chip renders ~119.5px at the prices this
 * shop actually charges. Refusing to wrap pushed the add-to-cart button out of the card's
 * own `overflow:hidden`: measured at x=144 against a clip edge of x=136, so the button was
 * not merely cramped, it painted ZERO visible pixels. Wrapping to a second line is the whole
 * fix, and it costs a taller card on the narrowest phones only.
 */
export function MemberPrice({ amount, className }: { amount: number; className?: string }) {
  return (
    <Chip tone="tint" className={cx('min-w-0', className)}>
      Member {formatIDR(amount)}
    </Chip>
  );
}

/* ---------- BrandMark ---------- */
/**
 * The Hydromart logo (H mark, wordmark and "Halal dan higienis"), in one place.
 *
 * A15 centralised five hand-built copies of the old teal circle, drop and typed "hydromart"
 * here. The owner's logo is a picture, so what is left to decide is how wide it is and which
 * ground it sits on.
 *
 * Two pictures, because one cannot serve both grounds. The logo's blue (#0066CB) is 3.1:1 on the
 * dark theme's surface and worse on the deep-teal footer, so "HYDRO" and the tagline wash out. A
 * white plate fixed that and read as a box dropped onto a dark screen, so the dark-ground picture
 * is the same logo with only the blue lifted to #8EC5FF.
 *   - on="page" (default): both pictures are in the markup and globals.css shows the one for the
 *     active theme, from the OS setting and from the manual `data-theme` override alike. The one
 *     not shown has no box, and a lazy image with no box is never fetched.
 *   - on="panel": a fixed dark panel (footer, login hero), dark in both themes: only the dark one.
 *
 * One accessible logo, not two: the wrapper is the image ("Hydromart") and the pictures inside
 * are decoration of it, or a reader would hear the name once per picture.
 *
 * Responsive by width, not height. The lockup is ~5.9:1, so a fixed height that looks right at
 * 412px pushes the next control off a 320px bar. Each size is a `clamp()` on the viewport, the
 * height follows from the file's own ratio, and `max-w-full` lets a squeezed flex row shrink it
 * proportionally instead of letting it run over its neighbour.
 *
 * `loading="lazy"`: a copy inside a `hidden sm:block` or `hidden md:flex` ancestor has no box on a
 * phone, and a lazy image with no box is never fetched. An eager one is, on every phone page, for
 * a logo nobody can see.
 */
type BrandSize = 'md' | 'nav' | 'lg';

const BRAND_WIDTH: Record<BrandSize, string> = {
  /** App bar, footer and tour: 134px at 320px wide, 164px from 390px up. */
  md: 'w-[clamp(124px,42vw,164px)]',
  /**
   * The top nav, which has a location picker, two links and the cart in the same row. From 640px
   * to 1023px that row is already full, so the logo is narrower there and does not shrink.
   */
  nav: 'w-[132px] lg:w-[164px]',
  /** The hero of a login screen: 176px on a phone, 224px from 933px up. */
  lg: 'w-[clamp(176px,24vw,224px)]',
};

const LOGO_LIGHT = '/brand/hydromart-logo.png';
const LOGO_DARK = '/brand/hydromart-logo-dark.png';

export function BrandMark({
  on = 'page',
  size = 'md',
  className,
}: {
  on?: 'page' | 'panel';
  size?: BrandSize;
  className?: string;
}) {
  const picture = (src: string, theme?: string) => (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      width={960}
      height={164}
      loading="lazy"
      decoding="async"
      className={cx('h-auto max-w-full', BRAND_WIDTH[size], theme)}
    />
  );
  return (
    <span
      role="img"
      aria-label="Hydromart"
      className={cx('inline-flex max-w-full align-top', className)}
    >
      {on === 'panel' ? (
        picture(LOGO_DARK)
      ) : (
        <>
          {picture(LOGO_LIGHT, 'brand-logo-light')}
          {picture(LOGO_DARK, 'brand-logo-dark')}
        </>
      )}
    </span>
  );
}

/* ---------- Badge ---------- */
export function Badge({
  tone = 'neutral',
  children,
}: {
  tone?: 'neutral' | 'brand' | 'success' | 'danger' | 'warning';
  children: ReactNode;
}) {
  const styles: Record<string, string> = {
    neutral: 'bg-[color:var(--surface-muted)] text-muted',
    brand: 'bg-brand-100 text-brand-800',
    success: 'bg-green-100 text-green-800',
    danger: 'bg-red-100 text-red-800',
    warning: 'bg-amber-100 text-amber-800',
  };
  return (
    <span
      className={cx(
        'inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold',
        styles[tone],
      )}
    >
      {children}
    </span>
  );
}

/* ---------- Toggle ---------- (accessible on/off switch) */
export function Toggle({
  on,
  onChange,
  label,
  disabled,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={cx(
        'flex h-[27px] w-[46px] flex-shrink-0 items-center rounded-full p-[3px] transition-colors disabled:opacity-50',
        // A12. 27px is well under what anyone can reliably hit, and this is the control that
        // turns notifications and subscriptions on and off. The target is grown with a
        // pseudo-element instead of the box, so the switch looks identical and no layout
        // that already places one moves by a pixel: 27 + 2×8.5 = 44, the touch floor.
        'relative before:absolute before:-inset-[8.5px] before:content-[""]',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-600',
        on ? 'justify-end bg-brand-600' : 'justify-start bg-[color:var(--surface-soft)]',
      )}
    >
      <span className="h-[21px] w-[21px] rounded-full bg-white shadow-card" />
    </button>
  );
}

/* ---------- Money ---------- */
export function Money({ amount, className }: { amount: number; className?: string }) {
  return <span className={cx('tabular-nums', className)}>{formatIDR(amount)}</span>;
}

/* ---------- Spinner ---------- */
export function Spinner({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="animate-spin"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeOpacity="0.25" strokeWidth="4" />
      <path
        d="M12 2a10 10 0 0 1 10 10"
        stroke="currentColor"
        strokeWidth="4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/* ---------- State blocks ---------- */
export function Skeleton({ className, testId }: { className?: string; testId?: string }) {
  return (
    <div
      className={cx('animate-pulse rounded-lg bg-[color:var(--surface-muted)]', className)}
      data-testid={testId}
    />
  );
}

export function CenterState({
  icon,
  title,
  children,
  action,
  state,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  /**
   * What this block MEANS, for anything reading the DOM rather than looking at it.
   *
   * A screen that failed to load renders here, and from the outside it is indistinguishable
   * from a screen that loaded fine: it has a heading, a paragraph and a button, so a harness
   * counting characters calls it content and passes. That is not hypothetical — the APK sweep
   * passed eight signed-out screens that way, every one of them showing "Missing bearer token".
   * Matching the copy instead would tie the check to one language and break on the next reword.
   */
  state?: 'error';
}) {
  return (
    <div
      data-state={state}
      className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center"
    >
      {icon && <div className="text-brand-500">{icon}</div>}
      <h2 className="text-lg font-semibold">{title}</h2>
      {children && <p className="max-w-sm text-sm text-muted">{children}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { t } = useT();
  return (
    <CenterState
      state="error"
      title={t('common.somethingWrong')}
      action={
        onRetry ? (
          <Button variant="secondary" onClick={onRetry}>
            {t('common.retry')}
          </Button>
        ) : undefined
      }
    >
      {message}
    </CenterState>
  );
}

/**
 * The failure of a read that fills a CONTROL, not a page: the depot dropdown, the category
 * list, the courier picker.
 *
 * `ErrorState` is page-sized and would blank the form somebody is halfway through, so these
 * reads used to render nothing at all — and an empty select is a sentence: it says the depot
 * has no couriers. This says the list is missing instead, and offers the same read again.
 */
export function LoadError({ onRetry, className }: { onRetry: () => void; className?: string }) {
  const { t } = useT();
  return (
    <p className={cx('text-xs text-[color:var(--danger)]', className)}>
      {t('common.loadFailed')}{' '}
      <button type="button" onClick={onRetry} className="font-semibold underline">
        {t('common.retry')}
      </button>
    </p>
  );
}

/**
 * A form's own failure line — the sentence under the button somebody just pressed.
 *
 * Thirty-six screens wrote this by hand as `{error && <p className="text-sm text-red-600">
 * {error}</p>}`, and not one of them carried a live region. A `<p>` that appears after a
 * submit is announced to nobody: to a screen reader the press produced silence, which
 * reads as a button that does nothing rather than a form that was rejected. `role="alert"`
 * is the entire point of this component — the styling only exists so the next copy of it
 * is not written by hand again, without one.
 *
 * `message` is nullable so a caller passes its state straight in: `<FormError
 * message={error} />` renders nothing when there is nothing to say.
 */
export function FormError({ message, className, id }: { message?: string | null; className?: string; id?: string }) {
  if (!message) return null;
  // With an id the message can be pointed at (`aria-describedby`) and focused after a failed submit.
  return (
    <p id={id} tabIndex={id ? -1 : undefined} role="alert" className={cx('text-sm font-medium text-[color:var(--danger)]', className)}>
      {message}
    </p>
  );
}

/**
 * What a truncated list has to say about itself.
 *
 * Eleven console screens read one page of a paginated endpoint and rendered it as the list.
 * Nothing on any of them was wrong to look at — that is the whole problem: 100 rows of 512
 * look exactly like 100 rows of 100, so the only way to find out was to count the depots by
 * hand. This states the two numbers and offers the rest, and it is deliberately rendered
 * even when there is no more to load: "512 dari 512" is the sentence that makes "100 dari
 * 512" legible as a shortfall rather than as a decoration.
 *
 * Not a scroll sentinel. An audit trail and an approvals queue are read by people who need
 * to know how much they have NOT seen; infinite scroll answers that question by hiding it.
 */
export function ListFooter({
  shown,
  total,
  hasMore,
  onMore,
  loading,
  error,
}: {
  shown: number;
  total: number;
  hasMore: boolean;
  onMore: () => void;
  loading?: boolean;
  /** A later page that failed: said here, under the rows that did load (the button retries it). */
  error?: string | null;
}) {
  const { t } = useT();
  // An empty list already says so through its own empty state; two sentences saying
  // "0 dari 0" under it would be noise.
  if (total === 0) return null;
  return (
    <div className="flex flex-wrap items-center justify-center gap-3 py-1">
      <span className="text-xs tabular-nums text-muted">
        {t('common.shownOfTotal', { shown, total })}
      </span>
      {error && hasMore && (
        <span role="alert" className="text-xs font-medium text-[color:var(--danger)]">
          {error}
        </span>
      )}
      {hasMore && (
        <Button variant="secondary" onClick={onMore} loading={loading}>
          {t('common.loadMore')}
        </Button>
      )}
    </div>
  );
}

/* ---------- Segmented ---------- */
/**
 * A pill-in-a-track switch for two or three mutually exclusive options. Extracted rather
 * than invented: this exact markup was written twice inside /account (language, theme), and
 * a third copy was about to appear for the rewards tabs.
 *
 * `aria-pressed` on each option rather than a radio group, matching what was already there —
 * these switch a view or a preference immediately, they do not stage a form value.
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
  label,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  className?: string;
  /** Names the set for a screen reader ("filter the log by event"); renders it as a group. */
  label?: string;
}) {
  return (
    <div
      role={label ? 'group' : undefined}
      aria-label={label}
      className={cx(
        'flex gap-1 rounded-full border border-app bg-[color:var(--surface-muted)] p-[3px]',
        className,
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          onClick={() => {
            if (option.value !== value) onChange(option.value);
          }}
          aria-pressed={option.value === value}
          className={cx(
            'rounded-full px-3.5 py-[5px] text-xs font-extrabold transition-colors',
            // A12, same reasoning as Toggle: the pill stays its designed size and the tap
            // target grows past it. These sit in filter rows where the neighbours are
            // ~6px away, so the pseudo-element is kept to what closes the 40px gap without
            // two adjacent segments overlapping each other's target.
            'relative before:absolute before:-inset-y-[7px] before:-inset-x-[2px] before:content-[""]',
            option.value === value ? 'bg-[color:var(--brand-pill)] text-on-brand' : 'text-muted',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/* ---------- ListRow ---------- */
/**
 * One row of a settings-style list: icon tile, title, optional subtitle, trailing slot.
 * The shape was copy-pasted in four places before this existed, which is also why it takes
 * either an `href` or an `onClick` — half of those rows navigate and half open a sheet.
 *
 * A row with neither is a plain row, not a broken button: some of them only display.
 */
export function ListRow({
  icon,
  title,
  subtitle,
  trailing,
  href,
  onClick,
  tone = 'default',
}: {
  icon?: ReactNode;
  // CA-3-57: a node, not a string — a row sometimes has to carry a badge next to its name
  // (the devices list marks which session is the one you are holding). A string is still a
  // ReactNode, so every existing caller is unaffected.
  title: ReactNode;
  subtitle?: string;
  trailing?: ReactNode;
  href?: string;
  onClick?: () => void;
  tone?: 'default' | 'danger';
}) {
  const body = (
    <>
      {icon && (
        <span className="flex h-9 w-9 flex-none items-center justify-center rounded-full bg-brand-50">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 text-left">
        <span
          className={cx(
            'block truncate text-[13.5px] font-extrabold',
            tone === 'danger' && 'text-[color:var(--danger)]',
          )}
        >
          {title}
        </span>
        {subtitle && <span className="mt-0.5 block truncate text-xs text-muted">{subtitle}</span>}
      </span>
      {trailing ?? ((href || onClick) && <CaretRight size={16} className="flex-none text-muted" />)}
    </>
  );

  const shell = 'flex w-full items-center gap-3.5 py-3.5 text-left';

  if (href) {
    return (
      <Link href={href} className={shell}>
        {body}
      </Link>
    );
  }
  if (onClick) {
    return (
      <button type="button" onClick={onClick} className={shell}>
        {body}
      </button>
    );
  }
  return <div className={shell}>{body}</div>;
}

/* ---------- StickyActionBar ---------- */
/**
 * The primary action of a screen, pinned above the fold on a phone and inline from `sm:` up.
 * Every commerce screen here puts its total and its CTA in a right-hand rail, which on a
 * phone lands at the bottom of a long scroll — permanently below the fold.
 *
 * Extracted from the product detail page, which had already solved this inline.
 *
 * The keyboard case is the reason this is a component and not a class string: Android
 * shrinks the WebView, so a bar pinned to the bottom ends up sitting on top of the keyboard,
 * over the field being typed into. Unlike the tab bar it must not disappear — the CTA is the
 * point of the screen — so it stops being sticky and rejoins the flow instead.
 */
export function StickyActionBar({
  children,
  className,
  unstickAt = 'sm',
}: {
  children: ReactNode;
  className?: string;
  /**
   * The width at which the screen has room to show the action inline again — usually `sm:`,
   * but `lg:` for a screen whose page is long enough that "inline" still means "off the
   * bottom of a tablet". Match it to where that screen's summary rail comes back.
   */
  unstickAt?: 'sm' | 'lg';
}) {
  const keyboardOpen = useKeyboardOpen();
  return (
    <div
      className={cx(
        // `flex-wrap`: at 320px the stepper, the CTA and the favourite button together
        // ran 119px past the screen, and `body` clips rather than scrolls — the CTA of the
        // busiest customer screen was partly off it. Wrapping puts the CTA on its own row
        // instead of off the edge.
        'z-10 flex flex-wrap items-center gap-3.5 border-t border-app bg-[color:var(--surface)] px-4 pt-3',
        // A3+E0. The gesture bar sits under this. `env(safe-area-inset-bottom)` alone is 0
        // on a WebView older than 140, which is most of the fleet, so the bar lands under
        // the system navigation and the CTA — the entire point of the screen — is a strip
        // the thumb cannot reach. The Capacitor plugin always injects
        // `--safe-area-inset-bottom`, and nothing in apps/web read it until now. `max()`
        // keeps the ordinary 0.75rem when the inset is 0 or absent.
        'pb-[max(0.75rem,var(--safe-area-inset-bottom,env(safe-area-inset-bottom)))]',
        '-mx-4',
        unstickAt === 'lg'
          ? 'lg:static lg:mx-0 lg:border-0 lg:bg-transparent lg:p-0 lg:pb-0'
          : 'sm:static sm:mx-0 sm:border-0 sm:bg-transparent sm:p-0 sm:pb-0',
        !keyboardOpen && 'sticky bottom-0',
        className,
      )}
    >
      {children}
    </div>
  );
}
