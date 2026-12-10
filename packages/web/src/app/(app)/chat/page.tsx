import { redirect } from "next/navigation";

// Ask has been replaced by Deep Search.
export default function Page() {
    redirect('/deepsearch');
}
