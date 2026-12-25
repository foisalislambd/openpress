import { AddPluginScreen } from '@/components/admin/extra-screens';
import { DirectoryBrowse } from '@/components/admin/directory-browse';
import { Screen } from '@/components/admin/screen';

export default function Page() {
  return (
    <>
      <Screen title="Add Plugins">
        <DirectoryBrowse kind="plugin" />
      </Screen>
      <AddPluginScreen />
    </>
  );
}
