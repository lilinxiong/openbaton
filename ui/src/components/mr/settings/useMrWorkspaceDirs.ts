import { useCallback, useState } from "preact/hooks";
import { pickDirectory } from "../../../api";
import type { TranslateFn } from "../../../types";

export interface UseMrWorkspaceDirsOptions {
  token: string;
  t: TranslateFn;
}

export function useMrWorkspaceDirs({ token, t }: UseMrWorkspaceDirsOptions) {
  const [workspaceDirs, setWorkspaceDirs] = useState<string[]>([]);
  const [newWorkspaceDir, setNewWorkspaceDir] = useState<string>("");
  const [pickingDir, setPickingDir] = useState<boolean>(false);
  const [dirPickNotice, setDirPickNotice] = useState<string | null>(null);

  const hydrateWorkspaceDirs = useCallback((dirs: readonly string[] | undefined) => {
    setWorkspaceDirs([...(dirs ?? [])]);
  }, []);

  const handleAddWorkspaceDir = () => {
    const trimmed = newWorkspaceDir.trim();
    if (!trimmed) return;
    if (!workspaceDirs.includes(trimmed)) {
      setWorkspaceDirs((prev) => [...prev, trimmed]);
    }
    setNewWorkspaceDir("");
    setDirPickNotice(null);
  };

  const handlePickWorkspaceDir = async () => {
    if (pickingDir) return;
    setPickingDir(true);
    setDirPickNotice(null);
    try {
      const res = await pickDirectory(token, { prompt: t("mrPickDirPrompt") });
      if (res.cancelled) return;
      if (res.ok && res.path) {
        const chosen = res.path.trim();
        if (chosen) {
          setWorkspaceDirs((prev) => (prev.includes(chosen) ? prev : [...prev, chosen]));
        }
        return;
      }
      setDirPickNotice(
        res.supported === false ? t("mrPickDirUnsupported") : res.error || t("mrPickDirFailed"),
      );
    } catch (err) {
      setDirPickNotice(err instanceof Error ? err.message : t("mrPickDirFailed"));
    } finally {
      setPickingDir(false);
    }
  };

  return {
    workspaceDirs,
    setWorkspaceDirs,
    newWorkspaceDir,
    setNewWorkspaceDir,
    pickingDir,
    dirPickNotice,
    hydrateWorkspaceDirs,
    handleAddWorkspaceDir,
    handlePickWorkspaceDir,
  };
}
