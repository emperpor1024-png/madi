import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";

export function Page({ title, back, children }: { title: string; back: string; children: ComponentChildren }) {
  return (
    <>
      <header class="bar">
        <a class="icon" href={back} aria-label="뒤로"><Icon d="M15 5l-7 7 7 7" /></a>
        <h1>{title}</h1>
      </header>
      <main class="page">{children}</main>
    </>
  );
}

export function Icon({ d }: { d: string }) {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export function when(iso: string): string {
  const date = new Date(iso);
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat("ko-KR", sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "long", day: "numeric" }).format(date);
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : "처리하지 못했습니다.");

export function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  useEffect(() => { load().then(setData, (e) => setError(messageOf(e))); }, []);
  return { data, setData, error };
}
