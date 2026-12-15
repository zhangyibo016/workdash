'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeModelOptions } from '@/lib/hermes/modelOptions';
import { buildTierCatalog, tierForModel } from '@/lib/hermes/tierModels';
import { fetchLlmTiers } from '@/lib/hermes/api';

// WorkDash's Hermes chat is a Magpie consumer: the picker must only expose
// models reachable through the Hermes Magpie provider, never the raw provider
// pools (school / stepfun / ...) that also live in ~/.hermes/config.yaml.
const HERMES_GATEWAY_PROVIDER = 'magpie-hermes';

/** Model ids are case-insensitive on the Hermes side; compare loosely. */
function sameModelId(a, b) {
  return (
    String(a || '').toLowerCase() === String(b || '').toLowerCase() &&
    Boolean(a)
  );
}

/**
 * The gateway reaps live agents; `/model` sent to a dead live session fails
 * with JSON-RPC `4001 session not found` instead of applying the switch.
 */
function isMissingSessionError(error) {
  return (
    error?.code === 4001 ||
    /session not found/i.test(String(error?.message || ''))
  );
}

/**
 * Model catalog + switching for the composer picker, driven by the LLM tier
 * registry (cheap / fast / balanced / …).
 *
 * The effective model is NEVER owned here — it is the canonical `state.model`
 * fed by `session.bound`/`session.info` and passed in as `currentModel`, so the
 * picker reflects every real change (dropdown switch, `/model` typed in the
 * composer, resume, reconnect, future agent routing) without a second source of
 * truth. Each tier resolves to a model that is also switchable via Hermes; a
 * pick dispatches `/model <id> --provider <slug>` (slash.exec → session.info).
 * Before a session exists, the choice parks as `pendingModel` and is applied at
 * `session.create` (see the facade), then confirmed by `session.bound`.
 *
 * @param {{
 *   runtime: object,
 *   currentModel: string,
 *   sessionId?: string | null,
 *   ready?: boolean,
 *   pendingModel?: { id: string, provider?: string, label?: string } | null,
 *   setPendingModel: (next: { id: string, provider?: string, label?: string } | null) => void,
 *   rebindSession?: () => Promise<string | null>,
 *   onError?: (error: Error) => void,
 * }} args
 */
export function useHermesModels({
  runtime,
  currentModel,
  sessionId = null,
  ready = false,
  pendingModel = null,
  setPendingModel,
  rebindSession,
  onError,
}) {
  const [raw, setRaw] = useState(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [switching, setSwitching] = useState(false);
  // 并发互斥用 ref：state 在异步回调里读到的是旧值，挡不住连点。
  const switchingRef = useRef(false);
  const [tiers, setTiers] = useState(null);
  const loadedFor = useRef(null);

  // Tier registry (same-origin app route). Independent of the Hermes WS.
  useEffect(() => {
    let alive = true;
    fetchLlmTiers()
      .then((rows) => {
        if (alive) setTiers(rows);
      })
      .catch(() => {
        if (alive) setTiers([]); // buildTierCatalog falls back to raw catalog
      });
    return () => {
      alive = false;
    };
  }, []);

  const reload = useCallback(async () => {
    setCatalogLoading(true);
    try {
      const result = await runtime.models.options();
      setRaw(result);
      loadedFor.current = runtime;
    } catch (error) {
      onError?.(error);
    } finally {
      setCatalogLoading(false);
    }
  }, [onError, runtime]);

  useEffect(() => {
    if (ready && loadedFor.current !== runtime) {
      reload();
    }
  }, [ready, reload, runtime]);

  const models = useMemo(() => {
    const normalized = normalizeModelOptions(raw);
    const gatewayOnly = {
      ...normalized,
      groups: normalized.groups.filter(
        (group) => group.slug === HERMES_GATEWAY_PROVIDER,
      ),
    };
    return buildTierCatalog(tiers || [], gatewayOnly);
  }, [raw, tiers]);

  // Friendly label for the trigger: the tier backing the canonical model, if any.
  const currentTier = useMemo(
    () => tierForModel(tiers || [], currentModel),
    [tiers, currentModel],
  );

  const loading = catalogLoading || tiers === null;

  // The canonical model lives in `state.model`; a pick is mirrored into
  // `pendingModel` so the trigger updates immediately. The first `/model`
  // after a resume can take ~20s while Hermes rebuilds the live agent, and
  // the old code left the trigger on the previous model for that whole time
  // (users read it as "the switch did nothing"). Clear the optimistic value
  // once the canonical model catches up.
  useEffect(() => {
    if (!pendingModel?.id) return;
    if (sameModelId(pendingModel.id, currentModel)) {
      setPendingModel?.(null);
    }
  }, [currentModel, pendingModel?.id, setPendingModel]);

  const switchModel = useCallback(
    async (model) => {
      const modelId = typeof model === 'string' ? model : model?.id;
      if (!modelId) return false;
      const provider = typeof model === 'string' ? undefined : model?.provider;
      const label = typeof model === 'string' ? undefined : model?.label;
      const command = provider
        ? `/model ${modelId} --provider ${provider}`
        : `/model ${modelId}`;
      const remember = () =>
        setPendingModel?.({ id: modelId, provider, label: label || modelId });

      // 并发互斥：上一次切换还挂着（slash.exec 冷重建 ~20s）时，再选只会
      // 排队一个更慢的重建并让 spinner 无限延长。ModelPicker 在 switching
      // 期间已禁用，这里是 hook 层的兜底。
      if (switchingRef.current) return false;

      // No live session yet: remember the choice, applied at first create.
      if (!sessionId) {
        remember();
        return true;
      }

      // Re-picking the active model used to rebuild the whole agent (and can
      // time out with `5030 slash worker timed out`); it is a no-op.
      if (sameModelId(modelId, currentModel)) {
        setPendingModel?.(null);
        return true;
      }

      setSwitching(true);
      switchingRef.current = true;
      remember();
      try {
        let target = sessionId;
        let result;
        try {
          // slash.exec runs the live switch and re-emits `session.info`, so
          // state.model updates canonically. Plain /model is session-scoped
          // (persist defaults off); --provider disambiguates repeated ids.
          result = await runtime.commands.exec({ sessionId: target, command });
        } catch (error) {
          // A reaped live id turns `/model` into `session not found`. Re-bind
          // the stored session (a fresh live id) and retry once.
          if (!isMissingSessionError(error) || !rebindSession) throw error;
          target = await rebindSession();
          if (!target) throw error;
          result = await runtime.commands.exec({ sessionId: target, command });
        }
        const output = String(result?.output || '');
        if (output && !/model switched/i.test(output)) {
          throw new Error(
            output.trim().split('\n')[0] || 'Model switch failed',
          );
        }
        return true;
      } catch (error) {
        // Roll the optimistic label back to the canonical model.
        setPendingModel?.(null);
        onError?.(error);
        return false;
      } finally {
        setSwitching(false);
        switchingRef.current = false;
      }
    },
    [currentModel, onError, rebindSession, runtime, sessionId, setPendingModel],
  );

  return {
    models,
    currentModel,
    currentTier,
    pendingModel,
    loading,
    switching,
    switchModel,
    reload,
  };
}
