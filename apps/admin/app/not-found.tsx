import { Plain } from "@/components/ui";

export default function NotFound() {
  return (
    <Plain title="Page not found">
      <p>
        <a href="/" className="link">
          Go to the overview
        </a>
      </p>
    </Plain>
  );
}
