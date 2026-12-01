"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Notice } from "./forms";

interface Provider {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}
interface Found {
  info: { uuid: string; name: string };
  provider: Provider;
}
type Begin = (address: string, chainId: number) => Promise<{ id: string; message: string } | { error: string }>;
type Complete = (id: string, signature: string) => Promise<{ error?: string }>;

/**
 * Lists the wallets installed in this browser (EIP-6963). Only two things are ever asked of a wallet:
 * its address, and a signature over the ownership statement. Never a transaction.
 */
export function ConnectWallet({
  begin,
  complete,
  t,
}: {
  begin: Begin;
  complete: Complete;
  t: Record<"none" | "connect" | "declined" | "done", string>;
}) {
  const router = useRouter();
  const [wallets, setWallets] = useState<Found[]>([]);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<{ error?: string; ok?: string }>({});
  useEffect(() => {
    const add = (e: Event) => {
      const found = (e as CustomEvent<Found>).detail;
      setWallets((w) => (w.some((x) => x.info.uuid === found.info.uuid) ? w : [...w, found]));
    };
    window.addEventListener("eip6963:announceProvider", add);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    return () => window.removeEventListener("eip6963:announceProvider", add);
  }, []);

  async function connect({ provider }: Found) {
    setBusy(true);
    setState({});
    try {
      const [address] = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      const chainId = Number(await provider.request({ method: "eth_chainId" }));
      const ch = await begin(String(address), chainId);
      if ("error" in ch) return setState({ error: ch.error });
      const hex = [...new TextEncoder().encode(ch.message)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const signature = await provider.request({ method: "personal_sign", params: [`0x${hex}`, address] });
      const result = await complete(ch.id, String(signature));
      setState(result.error ? { error: result.error } : { ok: t.done });
      router.refresh();
    } catch {
      setState({ error: t.declined });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-3">
      {wallets.length === 0 && <p className="text-muted">{t.none}</p>}
      <div className="flex flex-wrap gap-2">
        {wallets.map((found) => (
          <button
            key={found.info.uuid}
            type="button"
            className="btn btn-quiet"
            disabled={busy}
            onClick={() => connect(found)}
          >
            {t.connect} {found.info.name}
          </button>
        ))}
      </div>
      <Notice state={state} />
    </div>
  );
}
