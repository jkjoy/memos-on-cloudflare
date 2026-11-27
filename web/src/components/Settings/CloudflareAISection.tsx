import { create } from "@bufbuild/protobuf";
import { Button, Input, Switch } from "@usememos/ui";
import { isEqual } from "lodash-es";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useInstance } from "@/contexts/InstanceContext";
import { InstanceSetting_AIProviderType, InstanceSetting_Key, InstanceSettingSchema } from "@/types/proto/api/instance_service_pb";
import { useTranslate } from "@/utils/i18n";
import SettingGroup from "./SettingGroup";
import { SettingList, SettingListItem } from "./SettingList";
import SettingSection from "./SettingSection";
import useInstanceSettingUpdater, { buildInstanceSettingName } from "./useInstanceSettingUpdater";

const providerId = "cloudflare-ai";
const providerTitle = "Cloudflare Workers AI";
const defaultModel = "@cf/openai/whisper";

const CloudflareAISection = () => {
  const t = useTranslate();
  const { t: cloudflareT } = useTranslation("cloudflare");
  const { aiSetting } = useInstance();
  const saveInstanceSetting = useInstanceSettingUpdater();
  const enabled = aiSetting.transcription?.providerId === providerId;
  const model = aiSetting.transcription?.model || defaultModel;
  const language = aiSetting.transcription?.language || "";
  const [draft, setDraft] = useState({ enabled, model, language });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft({ enabled, model, language });
  }, [enabled, model, language]);

  const save = async () => {
    setSaving(true);
    try {
      const key = InstanceSetting_Key.AI;
      await saveInstanceSetting({
        key,
        setting: create(InstanceSettingSchema, {
          name: buildInstanceSettingName(key),
          value: {
            case: "aiSetting",
            value: {
              providers: draft.enabled
                ? [
                    {
                      id: providerId,
                      title: providerTitle,
                      type: InstanceSetting_AIProviderType.OPENAI,
                      apiKeySet: true,
                      apiKeyHint: "built-in",
                    },
                  ]
                : [],
              transcription: draft.enabled
                ? { providerId, model: draft.model.trim() || defaultModel, language: draft.language.trim() }
                : undefined,
            },
          },
        }),
        errorContext: "Save Cloudflare Workers AI settings",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingSection title={t("setting.ai.label")}>
      <SettingGroup title={providerTitle} description={cloudflareT("ai-description")}>
        <SettingList>
          <SettingListItem label={cloudflareT("transcription-enable")}>
            <Switch
              aria-label={cloudflareT("transcription-enable")}
              checked={draft.enabled}
              disabled={saving}
              onCheckedChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
            />
          </SettingListItem>
          {draft.enabled && (
            <>
              <SettingListItem label={t("setting.ai.transcription-model")}>
                <Input
                  className="font-mono"
                  value={draft.model}
                  placeholder={defaultModel}
                  disabled={saving}
                  onChange={(event) => setDraft((current) => ({ ...current, model: event.target.value }))}
                />
              </SettingListItem>
              <SettingListItem label={t("setting.ai.transcription-language")} description={t("setting.ai.transcription-language-help")}>
                <Input
                  value={draft.language}
                  placeholder={t("setting.ai.transcription-language-placeholder")}
                  disabled={saving}
                  onChange={(event) => setDraft((current) => ({ ...current, language: event.target.value }))}
                />
              </SettingListItem>
            </>
          )}
        </SettingList>
        <div className="flex justify-end">
          <Button disabled={saving || isEqual(draft, { enabled, model, language })} onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </div>
      </SettingGroup>
    </SettingSection>
  );
};

export default CloudflareAISection;
