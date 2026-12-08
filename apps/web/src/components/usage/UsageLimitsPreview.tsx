import { useAtomValue } from "@effect/atom-react";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
} from "@t3tools/shared/usageLimits";
import { T, useGT } from "gt-react";
import { useState, type ReactElement } from "react";

import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { Button } from "../ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { RefreshIcon } from "../ui/refresh-icon";
import { limitPresentations, useRefreshLimits } from "./UsageLimits";
import { readUsagePagePreferences, usageEnvironmentSelection } from "./usagePagePreferences";

/** Hovering the trigger shows each provider's pooled limits left, filtered as the Usage page was left. */
export function UsageLimitsPreview({ trigger }: { readonly trigger: ReactElement }) {
  return (
    <PreviewCard>
      <PreviewCardTrigger render={trigger} delay={350} closeDelay={150} />
      <PreviewCardPopup side="top" align="start" className="w-64">
        <div className="p-3">
          <UsageLimitsSummary />
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}

function UsageLimitsSummary() {
  const gt = useGT();
  // Read on open, so the card follows the filters last chosen on the Usage page.
  const [preferences] = useState(readUsagePagePreferences);
  const [now, setNow] = useState(() => Date.now());
  const [refreshing, setRefreshing] = useState(false);
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const refreshLimits = useRefreshLimits();
  const selectedEnvironmentIds = usageEnvironmentSelection(
    [...presentations.keys()],
    preferences.hiddenEnvironments,
  );
  const pools = collectLimitPools(
    collectLimitAccounts(
      limitPresentations(
        presentations,
        selectedEnvironmentIds,
        new Set(preferences.hiddenProviders),
      ),
    ),
    now,
  );
  const refresh = () => {
    setRefreshing(true);
    void refreshLimits(selectedEnvironmentIds)
      .catch(() => undefined)
      .finally(() => {
        setRefreshing(false);
        setNow(Date.now());
      });
  };

  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-medium">
          <T>Limits left</T>
        </span>
        <Button
          aria-busy={refreshing}
          aria-label={gt("Refresh limits")}
          disabled={refreshing}
          onClick={refresh}
          size="icon-xs"
          variant="ghost"
        >
          <RefreshIcon size="sm" refreshing={refreshing} />
        </Button>
      </div>
      {pools.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No provider reports subscription limits.</T>
        </p>
      ) : (
        pools.map((pool) => {
          const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
          return (
            <div key={pool.driver} className="flex flex-col gap-0.5">
              <span className="flex items-center gap-1.5 font-medium">
                <ProviderInstanceIcon
                  driverKind={pool.driver}
                  displayName={label}
                  indicatorBackground="var(--popover)"
                  className="size-3.5"
                  iconClassName="size-3"
                />
                {label}
              </span>
              {displayLimitWindows(pool).map((window) => (
                <span
                  key={`${window.kind}:${window.id}`}
                  className="flex justify-between gap-3 ps-5 text-muted-foreground"
                >
                  <span className="truncate">{window.label}</span>
                  <span className={cn("tabular-nums", !window.stale && "text-foreground")}>
                    {window.remainingPercent}%
                  </span>
                </span>
              ))}
            </div>
          );
        })
      )}
    </div>
  );
}
