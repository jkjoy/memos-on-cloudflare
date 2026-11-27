import { ServerIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useTranslate } from "@/utils/i18n";
import SettingGroup from "./SettingGroup";
import { SettingPanel } from "./SettingList";
import SettingSection from "./SettingSection";

const CloudflareStorageSection = () => {
  const t = useTranslate();
  const { t: cloudflareT } = useTranslation("cloudflare");

  return (
    <SettingSection title={t("setting.storage.label")}>
      <SettingGroup title={t("setting.storage.current-storage")}>
        <SettingPanel>
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2 mu-label text-mu-text">
              <ServerIcon className="size-4" />
              <span>{cloudflareT("storage-r2")}</span>
            </div>
            <p className="mu-caption text-mu-text-secondary">{cloudflareT("storage-description")}</p>
          </div>
        </SettingPanel>
      </SettingGroup>
    </SettingSection>
  );
};

export default CloudflareStorageSection;
