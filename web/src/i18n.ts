import i18n, { BackendModule, FallbackLng, FallbackLngObjList } from "i18next";
import { orderBy } from "lodash-es";
import { initReactI18next } from "react-i18next";
import { findNearestMatchedLanguage } from "./utils/i18n";

export const locales = orderBy([
  "ar",
  "az",
  "bg",
  "ca",
  "cs",
  "da",
  "de",
  "el",
  "en",
  "en-GB",
  "es",
  "et",
  "fa",
  "fi",
  "fr",
  "gl",
  "he",
  "hi",
  "hr",
  "hu",
  "id",
  "it",
  "ja",
  "ka-GE",
  "ko",
  "lt",
  "lv",
  "mr",
  "nb",
  "nl",
  "nn",
  "pl",
  "pt-PT",
  "pt-BR",
  "ro",
  "ru",
  "sk",
  "sl",
  "sr",
  "sv",
  "th",
  "tr",
  "uk",
  "vi",
  "zh-Hans",
  "zh-Hant",
]);

const fallbacks = {
  "zh-HK": ["zh-Hant", "en"],
  "zh-TW": ["zh-Hant", "en"],
  zh: ["zh-Hans", "en"],
} as FallbackLngObjList;

const cloudflareMessages: Record<string, Record<string, string>> = {
  en: {
    "ai-description": "Convert voice notes to text using a Whisper model on Cloudflare Workers AI.",
    "transcription-enable": "Enable audio transcription",
    "storage-r2": "Cloudflare R2 object storage",
    "storage-description": "Attachments are stored in the R2 bucket configured for this worker.",
  },
  "zh-Hans": {
    "ai-description": "通过 Cloudflare Workers AI 上的 Whisper 模型将语音备忘转为文字。",
    "transcription-enable": "启用语音转写",
    "storage-r2": "Cloudflare R2 对象存储",
    "storage-description": "附件存放在此 Worker 配置的 R2 存储桶中。",
  },
  "zh-Hant": {
    "ai-description": "透過 Cloudflare Workers AI 上的 Whisper 模型將語音備忘轉為文字。",
    "transcription-enable": "啟用語音轉寫",
    "storage-r2": "Cloudflare R2 物件儲存",
    "storage-description": "附件儲存在此 Worker 設定的 R2 儲存桶中。",
  },
};

const LazyImportPlugin: BackendModule = {
  type: "backend",
  init: function () {},
  read: function (language, namespace, callback) {
    const matchedLanguage = findNearestMatchedLanguage(language);
    if (namespace === "cloudflare") {
      callback(null, cloudflareMessages[matchedLanguage] ?? {});
      return;
    }
    import(`./locales/${matchedLanguage}.json`)
      .then((translationModule: Record<string, unknown>) => {
        callback(null, (translationModule.default as Record<string, unknown>) ?? translationModule);
      })
      .catch(() => {
        import("./locales/en.json")
          .then((translationModule: Record<string, unknown>) => {
            callback(null, (translationModule.default as Record<string, unknown>) ?? translationModule);
          })
          .catch((error: unknown) => {
            callback(error as Error, false);
          });
      });
  },
};

i18n
  .use(LazyImportPlugin)
  .use(initReactI18next)
  .init({
    detection: {
      order: ["navigator"],
    },
    interpolation: {
      escapeValue: false,
    },
    fallbackLng: {
      ...fallbacks,
      ...{ default: ["en"] },
    } as FallbackLng,
  });

export default i18n;
export type TLocale = (typeof locales)[number];
