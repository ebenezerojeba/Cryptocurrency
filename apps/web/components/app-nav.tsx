"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef } from "react";

interface Item {
  href: string;
  label: string;
  count?: number;
}

/** A side list on wide screens. On phones, three everyday destinations stay within thumb reach. */
export function AppNav({ items, label, more, unread }: { items: Item[]; label: string; more: string; unread: string }) {
  const path = usePathname();
  const menu = useRef<HTMLDetailsElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: closing on navigation is the point
  useEffect(() => {
    if (menu.current) menu.current.open = false;
  }, [path]);
  const link = (i: Item, className: string) => (
    <Link
      key={i.href}
      href={i.href}
      aria-current={path === i.href ? "page" : undefined}
      className={`${className} aria-[current=page]:font-semibold aria-[current=page]:text-cobalt`}
    >
      {i.label}
      {i.count ? (
        <span className="ms-2 min-w-6 rounded-full bg-cobalt px-2 text-center text-sm font-semibold text-on-cobalt">
          <span aria-hidden="true">{i.count > 99 ? "99+" : i.count}</span>
          <span className="sr-only">{unread}</span>
        </span>
      ) : null}
    </Link>
  );
  return (
    <>
      <nav aria-label={label} className="hidden lg:grid">
        {items.map((i) => link(i, "flex min-h-11 items-center"))}
      </nav>
      <nav
        aria-label={label}
        className="fixed inset-x-0 bottom-0 z-10 flex border-t border-line bg-sheet text-sm lg:hidden"
      >
        {[0, 1, 3]
          .flatMap((n) => items[n] ?? [])
          .map((i) => link(i, "flex min-h-14 flex-1 items-center justify-center"))}
        <details ref={menu} className="flex-1">
          <summary className="flex min-h-14 cursor-pointer list-none items-center justify-center">
            {more}
            {items.some((i) => i.count) && (
              <span className="ms-1 size-2 rounded-full bg-cobalt">
                <span className="sr-only">{unread}</span>
              </span>
            )}
          </summary>
          <div className="absolute inset-x-0 bottom-full grid border-t border-line bg-sheet px-5 py-2 text-base">
            {items.filter((_, n) => ![0, 1, 3].includes(n)).map((i) => link(i, "flex min-h-11 items-center"))}
          </div>
        </details>
      </nav>
    </>
  );
}
