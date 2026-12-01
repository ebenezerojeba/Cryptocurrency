import { Enroll } from "@/components/enroll";
import { Plain } from "@/components/ui";
import { beginEnrollment, completeEnrollment } from "@/lib/actions";

export default function EnrollPage() {
  return (
    <Plain title="Set up your administrator account">
      <Enroll begin={beginEnrollment} complete={completeEnrollment} />
    </Plain>
  );
}
