import { ProfileScreen } from '@/components/admin/extra-screens';
import { ProfileExtras } from '@/components/admin/parity-p2-screens';
import { SecurityScreen } from '@/components/admin/power-screens';
export default function Page() {
  return (
    <>
      <ProfileScreen />
      <ProfileExtras />
      <SecurityScreen />
    </>
  );
}
