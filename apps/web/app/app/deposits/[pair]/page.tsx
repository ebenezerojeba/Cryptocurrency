import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import QRCode from "qrcode";
import { CopyButton, Refresh } from "@/components/deposit";
import { ActionForm } from "@/components/forms";
import { requestAddress } from "@/lib/actions";
import { depositOptions } from "@/lib/data";
import { units } from "@/lib/format";
import { requireSession } from "@/lib/session";

export default async function Deposit({ params }: { params: Promise<{ pair: string }> }) {
  const s = await requireSession();
  const { pair } = await params;
  const o = (await depositOptions(s)).find((x) => x.id === pair);
  if (!o) notFound();
  const t = await getTranslations("deposits");
  const what = { symbol: o.symbol, network: o.network };
  const facts = [
    [t("network"), o.network],
    [t("minimum"), `${units(o.min_deposit, o.decimals)} ${o.symbol}`],
    [t("confirmations"), String(o.required_confirmations)],
    [t("contract"), o.contract_address ?? t("native")],
  ];
  return (
    <>
      <h1>{t("choose", what)}</h1>
      {(o.sandbox || o.is_test) && (
        <p role="status" className="border-s-4 border-danger ps-3 font-semibold text-danger">
          {t("sandbox")}
        </p>
      )}
      {o.reason ? (
        <p>{t(`reason.${o.reason}`)}</p>
      ) : o.address ? (
        <section className="grid max-w-xl gap-4">
          {/* biome-ignore lint/performance/noImgElement: a data URI gains nothing from the image optimizer */}
          <img
            src={await QRCode.toDataURL(o.address, { margin: 2, width: 220 })}
            alt={t("qr", what)}
            width={220}
            height={220}
          />
          <div className="grid gap-1">
            <p className="font-medium">{t("address", what)}</p>
            <p className="break-all text-lg" data-testid="deposit-address">
              {o.address}
            </p>
            <CopyButton text={o.address} label={t("copy")} done={t("copied")} />
          </div>
          <ul className="grid list-disc gap-2 ps-5">
            <li>
              <strong>{t("only", what)}</strong>
            </li>
            <li>{t("check")}</li>
            <li>{t("below")}</li>
          </ul>
          <dl className="grid gap-2 sm:grid-cols-2">
            {facts.map(([k, v]) => (
              <div key={k}>
                <dt className="text-sm text-muted">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      ) : o.requested ? (
        <>
          <p role="status">{t("creating")}</p>
          <Refresh everyMs={2000} />
        </>
      ) : (
        <section className="max-w-xl">
          <ActionForm action={requestAddress} submit={t("create")}>
            <input type="hidden" name="pair" value={o.id} />
            <p>{t("createNote", what)}</p>
          </ActionForm>
        </section>
      )}
    </>
  );
}
