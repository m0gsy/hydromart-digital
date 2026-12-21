'use client';

/** The red count on a nav row that opens the notification feed: one digit, then "9+". */
export function UnreadBadge({ count, label }: { count: number; label?: string }) {
  if (count <= 0) return null;
  return (
    <span
      aria-label={label}
      className="min-w-[18px] rounded-full bg-red-600 px-1 text-center text-[10px] font-extrabold leading-[18px] text-white"
    >
      {count > 9 ? '9+' : count}
    </span>
  );
}
