"use client";

// Client boundaries cannot load server translations; this is the one untranslated screen.
import messages from "@/messages/en.json";

export default function ErrorPage({ reset }: { error: Error; reset: () => void }) {
  return (
    <main className="mx-auto grid max-w-lg gap-4 px-5 py-16">
      <h1>{messages.app.errorTitle}</h1>
      <p>{messages.app.errorBody}</p>
      <button type="button" className="btn justify-self-start" onClick={reset}>
        {messages.app.retry}
      </button>
    </main>
  );
}
