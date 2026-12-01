import { ActionForm } from "@platform/ui/forms";
import { pauseWithdrawals } from "@/lib/actions";
import { Area, Field, inDays, Select } from "./ui";

const CATEGORIES = [
  ["SECURITY", "Security"],
  ["COMPLIANCE", "Compliance"],
  ["LEGAL", "Legal"],
  ["TECHNICAL", "Technical"],
] as const;

export function PauseForm({
  scope,
  submit,
  targets,
  target,
  message,
}: {
  scope: string;
  submit: string;
  targets?: readonly (readonly [string, string])[];
  target?: string;
  message: string;
}) {
  return (
    <ActionForm action={pauseWithdrawals} submit={submit}>
      <input type="hidden" name="scope" value={scope} />
      {targets ? (
        <Select label="What to pause" name="target" id={`t-${scope}`} options={targets} />
      ) : (
        <input type="hidden" name="target" value={target ?? ""} />
      )}
      <Select label="Category" name="category" id={`c-${scope}`} options={CATEGORIES} />
      <div className="grid gap-1">
        <label htmlFor={`m-${scope}`} className="font-medium">
          Message to customers (must be true)
        </label>
        <textarea id={`m-${scope}`} name="message" rows={3} className="field" defaultValue={message} required />
      </div>
      <Area label="Internal reason" name="reason" id={`r-${scope}`} />
      <Field
        label="Review by"
        hint="At most 30 days from now."
        name="reviewAt"
        id={`d-${scope}`}
        type="date"
        min={inDays(1)}
        max={inDays(29)}
        defaultValue={inDays(1)}
        required
      />
    </ActionForm>
  );
}
