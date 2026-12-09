/** @jsxImportSource preact */
import type { RefObject } from "preact";
import type { CliModel, ModelPoolKey, TranslateFn } from "../types";

export type PoolDragSource =
  | { type: "catalog"; cli: string; modelId: string }
  | { type: "pool"; cli: string; poolKey: ModelPoolKey; index: number; modelId: string };

export interface ModelPoolDefinition {
  key: ModelPoolKey;
  title: string;
  descKey: string;
  shortKey: string;
}

export interface ModelPoolBoxProps {
  id?: string;
  cliId: string;
  pool: ModelPoolDefinition;
  selectedIds: string[];
  modelMap: Map<string, CliModel>;
  catalogLoaded: boolean;
  t: TranslateFn;
  dragOverPool: ModelPoolKey | null;
  dragOverItemKey: string | null;
  draggingKey: string | null;
  dragSourceRef: RefObject<PoolDragSource | null>;
  onDragOverPool: (poolKey: ModelPoolKey | null) => void;
  onDragOverItem: (itemKey: string | null) => void;
  onDraggingKey: (itemKey: string | null) => void;
  onClearDragMarkers: () => void;
  onInsertItem: (poolKey: ModelPoolKey, modelId: string, targetIndex?: number) => void;
  onMoveItem: (poolKey: ModelPoolKey, fromIndex: number, toIndex: number) => void;
  onRemoveItem: (poolKey: ModelPoolKey, index: number) => void;
}

/** Drag-and-drop priority pool card for a single work mode or fallback pool. */
export function ModelPoolBox({
  id,
  cliId,
  pool,
  selectedIds,
  modelMap,
  catalogLoaded,
  t,
  dragOverPool,
  dragOverItemKey,
  draggingKey,
  dragSourceRef,
  onDragOverPool,
  onDragOverItem,
  onDraggingKey,
  onClearDragMarkers,
  onInsertItem,
  onMoveItem,
  onRemoveItem,
}: ModelPoolBoxProps) {
  const isFallbackPool = pool.key === "fallback_models";

  return (
    <div
      id={id}
      class={`pool-box ${dragOverPool === pool.key ? "pool-drop-active" : ""}`}
      style={isFallbackPool ? { borderStyle: "dashed" } : undefined}
      onDragOver={(e) => {
        const src = dragSourceRef.current;
        if (!src || src.cli !== cliId) return;
        e.preventDefault();
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = src.type === "pool" && src.poolKey === pool.key ? "move" : "copy";
        }
        if (dragOverPool !== pool.key) onDragOverPool(pool.key);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          if (dragOverPool === pool.key) onDragOverPool(null);
        }
      }}
      onDrop={(e) => {
        const src = dragSourceRef.current;
        if (!src || src.cli !== cliId) return;
        e.preventDefault();
        onClearDragMarkers();
        if (src.type === "catalog" || src.poolKey !== pool.key) onInsertItem(pool.key, src.modelId);
        else if (selectedIds.length > 1) onMoveItem(pool.key, src.index, selectedIds.length - 1);
      }}
    >
      <div class="pool-header">
        <div>
          <div class="pool-title">
            <span class="mono">{pool.title}</span>
            {isFallbackPool && <span class="badge">{t("poolFallbackTitle")}</span>}
            <span class="badge">{t("poolCount", { count: selectedIds.length })}</span>
          </div>
          <div class="pool-desc">{t(pool.descKey)}</div>
        </div>
      </div>
      {selectedIds.length ? (
        <div class="pool-list">
          {selectedIds.map((modelId, index) => {
            const info = modelMap.get(modelId);
            const displayName = info?.display_name && info.display_name !== modelId ? info.display_name : "";
            const itemKey = `${pool.key}:${index}:${modelId}`;
            return (
              <div
                key={`${pool.key}:${modelId}`}
                class={`pool-item ${draggingKey === itemKey ? "dragging" : ""} ${dragOverItemKey === itemKey ? "drag-over" : ""}`}
                draggable
                onDragStart={(e) => {
                  dragSourceRef.current = { type: "pool", cli: cliId, poolKey: pool.key, index, modelId };
                  onDraggingKey(itemKey);
                  if (e.dataTransfer) {
                    e.dataTransfer.effectAllowed = "copyMove";
                    e.dataTransfer.setData("text/plain", modelId);
                  }
                }}
                onDragEnd={onClearDragMarkers}
                onDragOver={(e) => {
                  const src = dragSourceRef.current;
                  if (!src || src.cli !== cliId) return;
                  e.preventDefault();
                  if (e.dataTransfer) {
                    e.dataTransfer.dropEffect = src.type === "pool" && src.poolKey === pool.key ? "move" : "copy";
                  }
                  if (dragOverItemKey !== itemKey) onDragOverItem(itemKey);
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    if (dragOverItemKey === itemKey) onDragOverItem(null);
                  }
                }}
                onDrop={(e) => {
                  const src = dragSourceRef.current;
                  if (!src || src.cli !== cliId) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onClearDragMarkers();
                  if (src.type === "pool" && src.poolKey === pool.key) onMoveItem(pool.key, src.index, index);
                  else onInsertItem(pool.key, src.modelId, index);
                }}
              >
                <div class="pool-item-left">
                  <span class="drag-handle" title={t("poolDragHint")}>⋮⋮</span>
                  <span class="priority-rank mono">#{index + 1}</span>
                  <div class="model-name-wrap">
                    <span class="model-id">{modelId}</span>
                    {displayName && <span class="model-display">{displayName}</span>}
                    {catalogLoaded && !info && (
                      <span class="badge warn" title={t("poolMissingTitle")}>{t("poolMissingBadge")}</span>
                    )}
                  </div>
                </div>
                <div class="pool-item-actions">
                  <button
                    type="button"
                    class="btn btn-icon"
                    disabled={index === 0}
                    title={t("moveUp")}
                    onClick={() => onMoveItem(pool.key, index, index - 1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    class="btn btn-icon"
                    disabled={index === selectedIds.length - 1}
                    title={t("moveDown")}
                    onClick={() => onMoveItem(pool.key, index, index + 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    class="btn btn-icon btn-danger"
                    title={t("remove")}
                    onClick={() => onRemoveItem(pool.key, index)}
                  >
                    ×
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div class="pool-empty">{t("poolEmpty", { short: t(pool.shortKey) })}</div>
      )}
    </div>
  );
}
