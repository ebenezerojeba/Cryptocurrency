import { ActionForm } from "@platform/ui/forms";
import { Field, Plain } from "@/components/ui";
import { login } from "@/lib/actions";

export default function Login() {
  return (
    <Plain title="Administrator sign-in">
      <ActionForm action={login} submit="Sign in">
        <Field label="Email address" name="email" type="email" autoComplete="username" required />
        <Field label="Password" name="password" type="password" autoComplete="current-password" required />
        <Field label="6-digit code" name="code" inputMode="numeric" autoComplete="one-time-code" required />
      </ActionForm>
    </Plain>
  );
}
