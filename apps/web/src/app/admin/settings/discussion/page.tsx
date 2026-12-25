import { DiscussionSettings } from '@/components/admin/extra-screens';
import { DiscussionDepthSettings } from '@/components/admin/parity-p2-screens';
export default function Page() {
  return (
    <>
      <DiscussionSettings />
      <DiscussionDepthSettings />
    </>
  );
}
