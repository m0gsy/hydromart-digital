'use client';

import { Badge } from '@/components/ui';
import { api } from '@/lib/api';
import { endpoints } from '@/lib/endpoints';
import { fetchAllPages } from '@/lib/fetch-all-pages';
import { useT } from '@/lib/locale-context';
import { useAsync } from '@/lib/use-async';
import type { Depot, Page } from '@/lib/types';

/**
 * Beside a product, banner or reward that belongs to ONE depot, so head office does not take it for the network's.
 * Draws nothing for a row of no depot. The names come from the public depot list, which every role may read.
 */
export function DepotOnlyBadge({ depotId }: { depotId?: string | null }) {
  const { t } = useT();
  const { data } = useAsync<Depot[]>(
    () =>
      depotId
        ? fetchAllPages<Depot>(({ page, limit }) =>
            api.getCached<Page<Depot>>(endpoints.depots.browse({ page, limit })),
          )
        : Promise.resolve([]),
    [depotId],
  );
  if (!depotId) return null;
  const depot = data?.find((d) => d.id === depotId)?.name;
  return (
    <Badge tone="neutral">
      {depot ? t('dashC.ownDepot.badge', { depot }) : t('dashC.ownDepot.badgeUnknown')}
    </Badge>
  );
}
