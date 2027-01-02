import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Plus,
  Trash2,
  Zap,
  Check,
  Eye,
  EyeOff,
  Activity,
  RefreshCw,
  ArrowUp,
  ArrowDown,
} from "lucide-react";
import { SettingContainer } from "../ui/SettingContainer";
import { SettingsGroup } from "../ui/SettingsGroup";
import { ToggleSwitch } from "../ui/ToggleSwitch";
import { Input } from "../ui/Input";
import { Button } from "../ui/Button";
import { Dropdown } from "../ui/Dropdown";
import { useSettings } from "../../hooks/useSettings";
import { commands } from "@/bindings";
import type { CloudTranscribeProvider } from "@/bindings";

interface CloudTranscriptionSettingsProps {
  grouped?: boolean;
}

const DEFAULT_PRESETS: Record<
  string,
  { label: string; base_url: string; model: string }
> = {
  bitrix: {
    label: "Bitrix24 (VibeCode)",
    base_url: "https://vibecode.bitrix24.tech/v1",
    model: "bitrix/deepdml/faster-whisper-large-v3-turbo-ct2",
  },
  groq: {
    label: "Groq Cloud",
    base_url: "https://api.groq.com/openai/v1",
    model: "whisper-large-v3-turbo",
  },
  openai: {
    label: "OpenAI",
    base_url: "https://api.openai.com/v1",
    model: "whisper-1",
  },
};

export const CloudTranscriptionSettings: React.FC<
  CloudTranscriptionSettingsProps
> = ({ grouped = true }) => {
  const { t } = useTranslation();
  const { getSetting, updateSetting, isUpdating } = useSettings();

  const enabled = getSetting("cloud_transcribe_enabled") ?? false;
  const isParallel = getSetting("cloud_transcribe_parallel") ?? false;
  const selectedProviderId =
    getSetting("cloud_transcribe_selected_provider_id") ?? "bitrix";
  const providers: CloudTranscribeProvider[] = getSetting(
    "cloud_transcribe_providers",
  ) ?? [
    {
      id: "bitrix",
      label: DEFAULT_PRESETS.bitrix.label,
      base_url: DEFAULT_PRESETS.bitrix.base_url,
      api_key: "",
      model: DEFAULT_PRESETS.bitrix.model,
      enabled: true,
    },
    {
      id: "groq",
      label: DEFAULT_PRESETS.groq.label,
      base_url: DEFAULT_PRESETS.groq.base_url,
      api_key: "",
      model: DEFAULT_PRESETS.groq.model,
      enabled: true,
    },
    {
      id: "openai",
      label: DEFAULT_PRESETS.openai.label,
      base_url: DEFAULT_PRESETS.openai.base_url,
      api_key: "",
      model: DEFAULT_PRESETS.openai.model,
      enabled: false,
    },
  ];

  // Local state for passwords show/hide
  const [showKeys, setShowKeys] = useState<Record<string, boolean>>({});

  // Local state for test connection status
  const [testStatus, setTestStatus] = useState<
    Record<string, { loading: boolean; result?: string; error?: string }>
  >({});

  const toggleShowKey = (id: string) => {
    setShowKeys((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleTestProvider = async (provider: CloudTranscribeProvider) => {
    setTestStatus((prev) => ({
      ...prev,
      [provider.id]: { loading: true },
    }));

    try {
      const res = await commands.testCloudTranscribeProvider(provider);
      if (res.status === "ok") {
        setTestStatus((prev) => ({
          ...prev,
          [provider.id]: { loading: false, result: res.data },
        }));
      } else {
        setTestStatus((prev) => ({
          ...prev,
          [provider.id]: { loading: false, error: res.error },
        }));
      }
    } catch (err: unknown) {
      setTestStatus((prev) => ({
        ...prev,
        [provider.id]: {
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const updateProviderField = (
    providerId: string,
    field: keyof CloudTranscribeProvider,
    val: string | boolean,
  ) => {
    const updated = providers.map((p) => {
      if (p.id === providerId) {
        return { ...p, [field]: val };
      }
      return p;
    });
    updateSetting("cloud_transcribe_providers", updated);
  };

  const handleAddPreset = (presetKey: keyof typeof DEFAULT_PRESETS) => {
    const preset = DEFAULT_PRESETS[presetKey];
    if (providers.some((p) => p.id === presetKey)) {
      return;
    }
    const newProvider: CloudTranscribeProvider = {
      id: presetKey,
      label: preset.label,
      base_url: preset.base_url,
      api_key: "",
      model: preset.model,
      enabled: true,
    };
    updateSetting("cloud_transcribe_providers", [...providers, newProvider]);
  };

  const handleAddCustom = () => {
    const customId = `custom_${Date.now()}`;
    const newProvider: CloudTranscribeProvider = {
      id: customId,
      label: t("cloudTranscription.customName"),
      base_url: "https://api.openai.com/v1",
      api_key: "",
      model: "whisper-1",
      enabled: true,
    };
    updateSetting("cloud_transcribe_providers", [...providers, newProvider]);
  };

  const handleDeleteProvider = (id: string) => {
    const updated = providers.filter((p) => p.id !== id);
    updateSetting("cloud_transcribe_providers", updated);
    if (selectedProviderId === id && updated.length > 0) {
      updateSetting("cloud_transcribe_selected_provider_id", updated[0].id);
    }
  };

  const handleMoveProvider = (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= providers.length) return;
    const reordered = [...providers];
    const [moved] = reordered.splice(index, 1);
    reordered.splice(targetIndex, 0, moved);
    updateSetting("cloud_transcribe_providers", reordered);
  };

  // Compute sequential fallback priority map (1-based) for display, matching build_cloud_provider_chain
  const priorityMap = new Map<string, number>();
  if (!isParallel) {
    let nextPriority = 1;
    const primary = providers.find((p) => p.id === selectedProviderId);
    if (primary && primary.base_url.trim() && primary.api_key.trim()) {
      priorityMap.set(primary.id, nextPriority++);
    }
    for (const p of providers) {
      if (
        p.id !== selectedProviderId &&
        p.enabled &&
        p.base_url.trim() &&
        p.api_key.trim()
      ) {
        priorityMap.set(p.id, nextPriority++);
      }
    }
    if (priorityMap.size === 0 && primary && primary.base_url.trim()) {
      priorityMap.set(primary.id, 1);
    }
  }

  const providerOptions = providers.map((p) => ({
    value: p.id,
    label: p.label || p.id,
  }));

  return (
    <SettingsGroup title={t("cloudTranscription.title")}>
      <ToggleSwitch
        checked={enabled}
        onChange={(val) => updateSetting("cloud_transcribe_enabled", val)}
        isUpdating={isUpdating("cloud_transcribe_enabled")}
        label={t("cloudTranscription.enabled")}
        description={t("cloudTranscription.description1")}
        descriptionMode="tooltip"
        grouped={grouped}
      />

      {enabled && (
        <>
          <ToggleSwitch
            checked={isParallel}
            onChange={(val) => updateSetting("cloud_transcribe_parallel", val)}
            isUpdating={isUpdating("cloud_transcribe_parallel")}
            label={t("cloudTranscription.parallel")}
            description={t("cloudTranscription.description2")}
            descriptionMode="tooltip"
            grouped={grouped}
          />

          {!isParallel && (
            <SettingContainer
              title={t("cloudTranscription.active")}
              description={t("cloudTranscription.description3")}
              descriptionMode="tooltip"
              layout="horizontal"
              grouped={grouped}
            >
              <Dropdown
                options={providerOptions}
                selectedValue={selectedProviderId}
                onSelect={(val) =>
                  updateSetting("cloud_transcribe_selected_provider_id", val)
                }
                className="flex-1 min-w-[280px]"
              />
            </SettingContainer>
          )}

          <div className="mt-4 space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-neutral-400">
                {t("cloudTranscription.configured")}
              </span>
              <div className="flex gap-2">
                {Object.entries(DEFAULT_PRESETS).map(([key, preset]) => {
                  if (providers.some((p) => p.id === key)) return null;
                  return (
                    <Button
                      key={key}
                      variant="secondary"
                      size="sm"
                      onClick={() => handleAddPreset(key)}
                    >
                      + {preset.label.split(" ")[0]}
                    </Button>
                  );
                })}
                <Button variant="secondary" size="sm" onClick={handleAddCustom}>
                  <Plus className="w-3.5 h-3.5 mr-1 inline" />{" "}
                  {t("cloudTranscription.custom")}
                </Button>
              </div>
            </div>

            {providers.map((p, index) => {
              const isActiveSingle = !isParallel && selectedProviderId === p.id;
              const isFallbackActive =
                !isParallel &&
                !isActiveSingle &&
                p.enabled &&
                Boolean(p.base_url.trim()) &&
                Boolean(p.api_key.trim());
              const isParticipant = isParallel ? p.enabled : isActiveSingle;
              const priority = priorityMap.get(p.id);
              const status = testStatus[p.id];

              return (
                <div
                  key={p.id}
                  className={`rounded-lg border p-4 transition-colors ${
                    isParticipant
                      ? "border-emerald-500/40 bg-emerald-950/10"
                      : isFallbackActive
                        ? "border-amber-500/30 bg-amber-950/5"
                        : "border-neutral-700/60 bg-neutral-800/30"
                  }`}
                >
                  <div className="flex items-center justify-between gap-3 mb-3">
                    <div className="flex items-center gap-2 flex-1 flex-wrap">
                      {!isParallel && priority !== undefined && (
                        <span
                          className={`text-[11px] font-mono font-semibold px-1.5 py-0.5 rounded ${
                            priority === 1
                              ? "bg-emerald-500/20 text-emerald-300"
                              : "bg-amber-500/20 text-amber-300"
                          }`}
                        >
                          {"#"}
                          {priority}
                        </span>
                      )}
                      <Input
                        type="text"
                        value={p.label}
                        onChange={(e) =>
                          updateProviderField(p.id, "label", e.target.value)
                        }
                        placeholder="Provider Name"
                        variant="compact"
                        className="font-medium text-sm max-w-[240px]"
                      />
                      {isParallel ? (
                        <label className="flex items-center gap-1.5 text-xs text-neutral-300 cursor-pointer ml-3 select-none">
                          <input
                            type="checkbox"
                            checked={p.enabled}
                            onChange={(e) =>
                              updateProviderField(
                                p.id,
                                "enabled",
                                e.target.checked,
                              )
                            }
                            className="rounded border-neutral-600 text-emerald-500 focus:ring-emerald-500"
                          />
                          <span>{t("cloudTranscription.participate")}</span>
                        </label>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              updateSetting(
                                "cloud_transcribe_selected_provider_id",
                                p.id,
                              )
                            }
                            className={`text-xs px-2.5 py-0.5 rounded-full font-medium transition-colors cursor-pointer ${
                              isActiveSingle
                                ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/30"
                                : "bg-neutral-800 text-neutral-400 border border-neutral-700 hover:text-neutral-200"
                            }`}
                          >
                            {isActiveSingle
                              ? t("cloudTranscription.selected")
                              : t("cloudTranscription.select")}
                          </button>
                          {!isActiveSingle && (
                            <label className="flex items-center gap-1.5 text-xs text-neutral-300 cursor-pointer ml-2 select-none">
                              <input
                                type="checkbox"
                                checked={p.enabled}
                                onChange={(e) =>
                                  updateProviderField(
                                    p.id,
                                    "enabled",
                                    e.target.checked,
                                  )
                                }
                                className="rounded border-neutral-600 text-amber-500 focus:ring-amber-500"
                              />
                              <span>
                                {t("cloudTranscription.useAsFallback")}
                              </span>
                            </label>
                          )}
                        </>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      {!isParallel && providers.length > 1 && (
                        <>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={index === 0}
                            onClick={() => handleMoveProvider(index, -1)}
                            title={t("cloudTranscription.moveUp")}
                            className="px-1.5 py-1"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={index === providers.length - 1}
                            onClick={() => handleMoveProvider(index, 1)}
                            title={t("cloudTranscription.moveDown")}
                            className="px-1.5 py-1"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </Button>
                        </>
                      )}
                      {p.id.startsWith("custom_") && (
                        <Button
                          variant="danger-ghost"
                          size="sm"
                          onClick={() => handleDeleteProvider(p.id)}
                          title={t("cloudTranscription.delete")}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3">
                    <div>
                      <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                        {t("cloudTranscription.endpoint")}
                      </label>
                      <Input
                        type="text"
                        value={p.base_url}
                        onChange={(e) =>
                          updateProviderField(p.id, "base_url", e.target.value)
                        }
                        placeholder="https://api.openai.com/v1"
                        variant="compact"
                        className="w-full text-xs font-mono"
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-[11px] font-medium text-neutral-400">
                          {t("cloudTranscription.key")}
                        </label>
                        <button
                          type="button"
                          onClick={() => toggleShowKey(p.id)}
                          className="text-neutral-500 hover:text-neutral-300 text-[10px] flex items-center gap-0.5 cursor-pointer"
                        >
                          {showKeys[p.id] ? (
                            <>
                              <EyeOff className="w-2.5 h-2.5" />{" "}
                              {t("cloudTranscription.hide")}
                            </>
                          ) : (
                            <>
                              <Eye className="w-2.5 h-2.5" />{" "}
                              {t("cloudTranscription.show")}
                            </>
                          )}
                        </button>
                      </div>
                      <Input
                        type={showKeys[p.id] ? "text" : "password"}
                        value={p.api_key}
                        onChange={(e) =>
                          updateProviderField(p.id, "api_key", e.target.value)
                        }
                        placeholder="sk-... or vibe_api_..."
                        variant="compact"
                        className="w-full text-xs font-mono"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-medium text-neutral-400 mb-1">
                        {t("cloudTranscription.model")}
                      </label>
                      <Input
                        type="text"
                        value={p.model}
                        onChange={(e) =>
                          updateProviderField(p.id, "model", e.target.value)
                        }
                        placeholder="whisper-1"
                        variant="compact"
                        className="w-full text-xs font-mono"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-2.5 border-t border-neutral-800/80">
                    <div className="flex items-center gap-2.5 text-xs">
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={status?.loading || !p.base_url.trim()}
                        onClick={() => handleTestProvider(p)}
                        className="text-xs py-1"
                      >
                        {status?.loading ? (
                          <RefreshCw className="w-3.5 h-3.5 animate-spin mr-1 inline" />
                        ) : (
                          <Activity className="w-3.5 h-3.5 mr-1 inline" />
                        )}
                        {status?.loading
                          ? t("cloudTranscription.checking")
                          : t("cloudTranscription.test")}
                      </Button>

                      {status?.result && (
                        <span className="text-emerald-400 font-medium flex items-center gap-1">
                          <Check className="w-3.5 h-3.5" /> {status.result}
                        </span>
                      )}
                      {status?.error && (
                        <span className="text-red-400 font-medium break-all max-w-[500px]">
                          {"✗"} {status.error}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mt-3 p-3 rounded-lg bg-neutral-900/40 border border-neutral-800 text-xs text-neutral-400 flex items-start gap-2">
            <Zap className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
            <div>
              <span className="font-medium text-neutral-200">
                {t("cloudTranscription.fallback")}
              </span>{" "}
              {t("cloudTranscription.fallbackDescription")}
            </div>
          </div>
        </>
      )}
    </SettingsGroup>
  );
};
