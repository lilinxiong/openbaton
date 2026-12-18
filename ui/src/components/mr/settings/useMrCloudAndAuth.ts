import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import {
  acceptGlobalThirdPartyDisclaimer,
  clearMrAuth,
  clearNativeHostCookies,
  fetchPlugins,
  fetchProviders,
  isNativeAuthBridgeAvailable,
  openNativeHostLogin,
  saveMrAuthCookies,
  saveMrAuthToken,
  updateCodeRabbitPluginConfig,
  updateMrCloudWhitelist,
  updateProviderMrAccess,
} from "../../../api";
import type {
  ApiProviderStatus,
  CodeRabbitPluginStatus,
  HostAuthSessionSummary,
  MrConfigResponse,
  MrPlatform,
  TranslateFn,
  UpdateCodeRabbitAddHostRequest,
} from "../../../types";
import { normalizeProvidersCollection } from "../../ProvidersView";
import { deriveLoginInfo } from "./types";

export interface UseMrCloudAndAuthOptions {
  token: string;
  configData: MrConfigResponse | null;
  t: TranslateFn;
  onConfigUpdated: (next: MrConfigResponse) => void;
  skipNextConfigHydrateRef: { current: boolean };
  syncMrConfigFromServer: () => Promise<void>;
}

export function useMrCloudAndAuth({
  token,
  configData,
  t,
  onConfigUpdated,
  skipNextConfigHydrateRef,
  syncMrConfigFromServer,
}: UseMrCloudAndAuthOptions) {
  const [codeRabbit, setCodeRabbit] = useState<CodeRabbitPluginStatus | null>(null);
  const [crBusy, setCrBusy] = useState<boolean>(false);
  const [providers, setProviders] = useState<ApiProviderStatus[]>([]);
  const [providerBusyIds, setProviderBusyIds] = useState<Record<string, boolean>>({});
  const [globalDisclaimerAcceptedAt, setGlobalDisclaimerAcceptedAt] = useState<string>(
    () => configData?.thirdPartyDisclaimerAcceptedAt ?? "",
  );
  const [globalDisclaimerChecked, setGlobalDisclaimerChecked] = useState<boolean>(false);
  const [globalDisclaimerBusy, setGlobalDisclaimerBusy] = useState<boolean>(false);
  const [cloudAllowedHosts, setCloudAllowedHosts] = useState<string[]>(
    () => [...(configData?.cloudAllowedHosts ?? [])],
  );
  const [cloudWhitelistBusy, setCloudWhitelistBusy] = useState<boolean>(false);
  const [cloudNotice, setCloudNotice] = useState<{ type: "success" | "error"; text: string } | null>(
    null,
  );

  const [sessions, setSessions] = useState<HostAuthSessionSummary[]>([]);
  const [authInput, setAuthInput] = useState<string>("");
  const [authPlatform, setAuthPlatform] = useState<MrPlatform>("gitlab");
  const [authTokenValue, setAuthTokenValue] = useState<string>("");
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authNotice, setAuthNotice] = useState<{ type: "success" | "error"; text: string } | null>(
    null,
  );

  const hasNativeBridge = useMemo(() => isNativeAuthBridgeAvailable(), []);

  const refreshCloudAccessState = useCallback(async () => {
    try {
      const [pluginsRes, providersRes] = await Promise.all([
        fetchPlugins(token).catch(() => null),
        fetchProviders(token).catch(() => null),
      ]);
      if (pluginsRes?.plugins?.coderabbit) {
        setCodeRabbit(pluginsRes.plugins.coderabbit);
      }
      if (providersRes) {
        setProviders(normalizeProvidersCollection(providersRes.providers));
      }
      const resolvedDisclaimer =
        pluginsRes?.thirdPartyDisclaimerAcceptedAt ||
        providersRes?.thirdPartyDisclaimerAcceptedAt ||
        pluginsRes?.plugins?.coderabbit?.config?.disclaimer_accepted_at ||
        "";
      if (resolvedDisclaimer) {
        setGlobalDisclaimerAcceptedAt(resolvedDisclaimer);
      }
    } catch {
      // ignore background load errors
    }
  }, [token]);

  useEffect(() => {
    void refreshCloudAccessState();
  }, [refreshCloudAccessState]);

  const hydrateCloudAndSessionsFromConfig = useCallback((cfgData: MrConfigResponse) => {
    setSessions([...(cfgData.authSessions ?? [])]);
    setCloudAllowedHosts([...(cfgData.cloudAllowedHosts ?? [])]);
    if (cfgData.thirdPartyDisclaimerAcceptedAt) {
      setGlobalDisclaimerAcceptedAt(cfgData.thirdPartyDisclaimerAcceptedAt);
    }
  }, []);

  const codeRabbitInstalled = Boolean(codeRabbit?.installed);
  const effectiveDisclaimerAcceptedAt =
    globalDisclaimerAcceptedAt ||
    configData?.thirdPartyDisclaimerAcceptedAt ||
    codeRabbit?.config.disclaimer_accepted_at ||
    providers.find((p) => p.disclaimer_accepted_at)?.disclaimer_accepted_at ||
    "";
  const hasGlobalDisclaimer = Boolean(effectiveDisclaimerAcceptedAt);
  const canToggleCodeRabbit =
    codeRabbitInstalled && (hasGlobalDisclaimer || globalDisclaimerChecked);

  const handleAcceptGlobalDisclaimer = async () => {
    if (globalDisclaimerBusy || !globalDisclaimerChecked) return;
    setGlobalDisclaimerBusy(true);
    setCloudNotice(null);
    try {
      const res = await acceptGlobalThirdPartyDisclaimer(token);
      const ts = res.thirdPartyDisclaimerAcceptedAt;
      setGlobalDisclaimerAcceptedAt(ts);
      setGlobalDisclaimerChecked(false);
      setCodeRabbit((prev) =>
        prev
          ? {
              ...prev,
              config: {
                ...prev.config,
                disclaimer_accepted_at: prev.config.disclaimer_accepted_at || ts,
              },
            }
          : prev,
      );
      setProviders((prev) =>
        prev.map((p) => ({
          ...p,
          disclaimer_accepted_at: p.disclaimer_accepted_at || ts,
        })),
      );
      await syncMrConfigFromServer();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setGlobalDisclaimerBusy(false);
    }
  };

  const handleCloudWhitelistAddHost = async (payload: UpdateCodeRabbitAddHostRequest) => {
    setCloudWhitelistBusy(true);
    setCloudNotice(null);
    try {
      const res = await updateMrCloudWhitelist(token, {
        acceptDisclaimer: true,
        addHost: payload,
      });
      setCloudAllowedHosts([...(res.cloudAllowedHosts ?? [])]);
      if (res.thirdPartyDisclaimerAcceptedAt) {
        setGlobalDisclaimerAcceptedAt(res.thirdPartyDisclaimerAcceptedAt);
      }
      skipNextConfigHydrateRef.current = true;
      onConfigUpdated(res);
      await refreshCloudAccessState();
    } finally {
      setCloudWhitelistBusy(false);
    }
  };

  const handleCloudWhitelistRemoveHost = async (host: string) => {
    if (cloudWhitelistBusy) return;
    setCloudWhitelistBusy(true);
    setCloudNotice(null);
    try {
      const res = await updateMrCloudWhitelist(token, { removeHost: host });
      setCloudAllowedHosts([...(res.cloudAllowedHosts ?? [])]);
      skipNextConfigHydrateRef.current = true;
      onConfigUpdated(res);
      await refreshCloudAccessState();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCloudWhitelistBusy(false);
    }
  };

  const handleCodeRabbitToggle = async (nextEnabled: boolean) => {
    if (crBusy) return;
    setCrBusy(true);
    setCloudNotice(null);
    try {
      const res = await updateCodeRabbitPluginConfig(token, {
        enabled: nextEnabled,
        ...(nextEnabled &&
        !codeRabbit?.config.disclaimer_accepted_at &&
        (hasGlobalDisclaimer || globalDisclaimerChecked)
          ? { acceptDisclaimer: true }
          : {}),
      });
      setCodeRabbit(res.plugin);
      if (res.plugin.config.disclaimer_accepted_at) {
        setGlobalDisclaimerAcceptedAt(
          (prev) => prev || res.plugin.config.disclaimer_accepted_at || "",
        );
      }
      await syncMrConfigFromServer();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCrBusy(false);
    }
  };

  const handleProviderToggleMr = async (provider: ApiProviderStatus, nextEnabled: boolean) => {
    if (providerBusyIds[provider.id]) return;
    setProviderBusyIds((prev) => ({ ...prev, [provider.id]: true }));
    setCloudNotice(null);
    try {
      const res = await updateProviderMrAccess(token, provider.id, {
        mrEnabled: nextEnabled,
        ...(nextEnabled &&
        !provider.disclaimer_accepted_at &&
        (hasGlobalDisclaimer || globalDisclaimerChecked)
          ? { acceptDisclaimer: true }
          : {}),
      });
      setProviders((prev) => prev.map((p) => (p.id === res.provider.id ? res.provider : p)));
      if (res.provider.disclaimer_accepted_at) {
        setGlobalDisclaimerAcceptedAt(
          (prev) => prev || res.provider.disclaimer_accepted_at || "",
        );
      }
      await syncMrConfigFromServer();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProviderBusyIds((prev) => ({ ...prev, [provider.id]: false }));
    }
  };

  const handleOpenNativeLogin = async () => {
    const info = deriveLoginInfo(authInput, authPlatform);
    if (!info) return;
    setAuthBusy(true);
    setAuthNotice(null);
    try {
      const result = await openNativeHostLogin({
        url: info.url,
        host: info.host,
        platform: info.platform,
      });
      if (result.cancelled) {
        setAuthNotice({ type: "error", text: t("mrAuthCancelledNotice", { host: info.host }) });
        return;
      }
      if (result.error) {
        setAuthNotice({
          type: "error",
          text: t("mrAuthFailedNotice", { host: info.host, err: result.error }),
        });
        return;
      }
      const res = await saveMrAuthCookies(token, {
        host: result.host || info.host,
        platform: info.platform,
        cookies: result.cookies ?? [],
      });
      setSessions(res.sessions);
      if (configData) {
        onConfigUpdated({ ...configData, authSessions: res.sessions });
      }
      setAuthInput("");
      setAuthNotice({ type: "success", text: `${info.host} ✓` });
    } catch (err) {
      setAuthNotice({
        type: "error",
        text: t("mrAuthFailedNotice", {
          host: info.host,
          err: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSaveManualToken = async () => {
    const info = deriveLoginInfo(authInput, authPlatform);
    const tok = authTokenValue.trim();
    if (!info || !tok) return;
    setAuthBusy(true);
    setAuthNotice(null);
    try {
      const res = await saveMrAuthToken(token, { host: info.host, token: tok });
      setSessions(res.sessions);
      if (configData) {
        onConfigUpdated({ ...configData, authSessions: res.sessions });
      }
      setAuthTokenValue("");
      setAuthNotice({ type: "success", text: `${info.host} ✓` });
    } catch (err) {
      setAuthNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleClearSession = async (host: string) => {
    setAuthBusy(true);
    setAuthNotice(null);
    try {
      const res = await clearMrAuth(token, host);
      await clearNativeHostCookies(host);
      setSessions(res.sessions);
      if (configData) {
        onConfigUpdated({ ...configData, authSessions: res.sessions });
      }
    } catch (err) {
      setAuthNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAuthBusy(false);
    }
  };

  return {
    codeRabbit,
    codeRabbitInstalled,
    canToggleCodeRabbit,
    crBusy,
    providers,
    providerBusyIds,
    globalDisclaimerChecked,
    setGlobalDisclaimerChecked,
    globalDisclaimerBusy,
    effectiveDisclaimerAcceptedAt,
    hasGlobalDisclaimer,
    cloudAllowedHosts,
    cloudWhitelistBusy,
    cloudNotice,
    setCloudNotice,
    sessions,
    authInput,
    setAuthInput,
    authPlatform,
    setAuthPlatform,
    authTokenValue,
    setAuthTokenValue,
    authBusy,
    authNotice,
    setAuthNotice,
    hasNativeBridge,
    hydrateCloudAndSessionsFromConfig,
    handleAcceptGlobalDisclaimer,
    handleCloudWhitelistAddHost,
    handleCloudWhitelistRemoveHost,
    handleCodeRabbitToggle,
    handleProviderToggleMr,
    handleOpenNativeLogin,
    handleSaveManualToken,
    handleClearSession,
  };
}
