"use client";

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="mx-auto grid max-w-lg gap-4 px-5 py-16">
      <h1>Something went wrong</h1>
      <p>The action may not have completed. Reload and check before repeating it.</p>
      <button type="button" className="btn justify-self-start" onClick={reset}>
        Reload
      </button>
    </main>
  );
}
