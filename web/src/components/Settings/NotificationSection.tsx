import { create } from "@bufbuild/protobuf";
import { Badge, Button, Checkbox, Input } from "@usememos/ui";
import { useEffect, useMemo, useState } from "react";
import { instanceServiceClient } from "@/connect";
import { useInstance } from "@/contexts/InstanceContext";
import { isFieldManaged, useManagedResource } from "@/hooks/useConfigurationQueries";
import useCurrentUser from "@/hooks/useCurrentUser";
import { handleError } from "@/lib/error";
import { showErrorToast, toast } from "@/lib/toast";
import {
  InstanceSetting_Key,
  type InstanceSetting_NotificationSetting_EmailSetting,
  InstanceSettingSchema,
  TestInstanceEmailSettingRequestSchema,
} from "@/types/proto/api/instance_service_pb";
import { useTranslate } from "@/utils/i18n";
import ManagedByConfigurationChip from "./ManagedByConfigurationChip";
import SettingGroup from "./SettingGroup";
import { SettingList, SettingListItem } from "./SettingList";
import SettingSection from "./SettingSection";
import useInstanceSettingUpdater, { buildInstanceSettingName } from "./useInstanceSettingUpdater";

const EMAIL_FIELDS = ["enabled", "fromEmail", "fromName", "replyTo"] as const;
type EmailField = (typeof EMAIL_FIELDS)[number];
type EmailSetting = Pick<InstanceSetting_NotificationSetting_EmailSetting, EmailField>;

type Requirement = "required" | "optional";

const FieldLabel = ({ label, requirementLabel, requirement }: { label: string; requirementLabel: string; requirement: Requirement }) => (
  <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5">
    <span>{label}</span>
    <Badge tone={requirement === "optional" ? "outline" : "neutral"}>{requirementLabel}</Badge>
  </span>
);

const NotificationSection = () => {
  const t = useTranslate();
  const managed = useManagedResource(buildInstanceSettingName(InstanceSetting_Key.NOTIFICATION));
  const emailLocked = (field: EmailField) => isFieldManaged(managed, `notificationSetting.email.${field}`);
  const saveInstanceSetting = useInstanceSettingUpdater();
  const currentUser = useCurrentUser();
  const { notificationSetting } = useInstance();
  const storedEmail = notificationSetting.email;
  const originalEmail = useMemo<EmailSetting>(
    () => ({
      enabled: storedEmail?.enabled ?? false,
      fromEmail: storedEmail?.fromEmail ?? "",
      fromName: storedEmail?.fromName ?? "",
      replyTo: storedEmail?.replyTo ?? "",
    }),
    [storedEmail],
  );
  const [emailSetting, setEmailSetting] = useState(originalEmail);
  const [isTestingEmail, setIsTestingEmail] = useState(false);

  useEffect(() => {
    setEmailSetting(originalEmail);
  }, [originalEmail]);

  const requirementLabel = (requirement: Requirement) => t(`setting.notification.requirement-${requirement}`);
  const fieldLabel = (label: string, requirement: Requirement) => (
    <FieldLabel label={label} requirement={requirement} requirementLabel={requirementLabel(requirement)} />
  );

  const updateEmailSetting = (partial: Partial<EmailSetting>) => {
    setEmailSetting((current) => ({ ...current, ...partial }));
  };

  const hasSender = Boolean(emailSetting.fromEmail.trim());
  const allowSave = (!emailSetting.enabled || hasSender) && EMAIL_FIELDS.some((field) => emailSetting[field] !== originalEmail[field]);
  const canTestEmail = hasSender && Boolean(currentUser?.email?.trim());

  const saveNotificationSetting = async () => {
    await saveInstanceSetting({
      key: InstanceSetting_Key.NOTIFICATION,
      setting: create(InstanceSettingSchema, {
        name: buildInstanceSettingName(InstanceSetting_Key.NOTIFICATION),
        value: {
          case: "notificationSetting",
          value: { email: emailSetting },
        },
      }),
      errorContext: "Update notification settings",
    });
  };

  const testEmailSetting = async () => {
    const recipientEmail = currentUser?.email?.trim();
    if (!recipientEmail) {
      showErrorToast(t("setting.notification.test-email-missing-recipient"));
      return;
    }

    setIsTestingEmail(true);
    try {
      await instanceServiceClient.testInstanceEmailSetting(
        create(TestInstanceEmailSettingRequestSchema, {
          email: emailSetting,
          recipientEmail,
        }),
      );
      toast.add({ title: t("setting.notification.test-email-success", { email: recipientEmail }), type: "success" });
    } catch (error: unknown) {
      await handleError(error, showErrorToast, { context: "Send test email" });
    } finally {
      setIsTestingEmail(false);
    }
  };

  return (
    <SettingSection title={t("setting.notification.label")}>
      <SettingGroup
        title={t("setting.notification.email-title")}
        description={t("setting.notification.email-description")}
        actions={EMAIL_FIELDS.some(emailLocked) ? <ManagedByConfigurationChip resource={managed} /> : undefined}
      >
        <SettingList>
          <SettingListItem
            label={t("setting.notification.email-enabled")}
            description={t("setting.notification.email-enabled-description")}
          >
            <Checkbox
              disabled={emailLocked("enabled")}
              checked={emailSetting.enabled}
              onCheckedChange={(enabled) => updateEmailSetting({ enabled })}
            />
          </SettingListItem>

          <SettingListItem
            label={fieldLabel(t("setting.notification.from-email"), "required")}
            description={t("setting.notification.from-email-description")}
          >
            <Input
              className="w-full max-w-full sm:w-80"
              type="email"
              value={emailSetting.fromEmail}
              disabled={emailLocked("fromEmail")}
              placeholder="memos@example.com"
              aria-required={emailSetting.enabled}
              onChange={(e) => updateEmailSetting({ fromEmail: e.target.value })}
            />
          </SettingListItem>

          <SettingListItem
            label={fieldLabel(t("setting.notification.from-name"), "optional")}
            description={t("setting.notification.from-name-description")}
          >
            <Input
              className="w-full max-w-full sm:w-80"
              value={emailSetting.fromName}
              disabled={emailLocked("fromName")}
              placeholder="Memos"
              onChange={(e) => updateEmailSetting({ fromName: e.target.value })}
            />
          </SettingListItem>

          <SettingListItem
            label={fieldLabel(t("setting.notification.reply-to"), "optional")}
            description={t("setting.notification.reply-to-description")}
          >
            <Input
              className="w-full max-w-full sm:w-80"
              type="email"
              value={emailSetting.replyTo}
              disabled={emailLocked("replyTo")}
              placeholder="support@example.com"
              onChange={(e) => updateEmailSetting({ replyTo: e.target.value })}
            />
          </SettingListItem>
        </SettingList>
      </SettingGroup>

      <div className="w-full flex flex-col justify-end gap-2 sm:flex-row">
        <Button variant="neutral" disabled={!canTestEmail || isTestingEmail} onClick={testEmailSetting}>
          {isTestingEmail ? t("setting.notification.test-email-sending") : t("setting.notification.test-email")}
        </Button>
        <Button variant="primary" disabled={!allowSave} onClick={saveNotificationSetting}>
          {t("common.save")}
        </Button>
      </div>
    </SettingSection>
  );
};

export default NotificationSection;
