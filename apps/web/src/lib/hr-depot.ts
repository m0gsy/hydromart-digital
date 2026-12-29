import { useState } from 'react';

import { useAuth } from './auth-context';
import { useDepot } from './depot-context';
import { mayTouchHrRow } from './roles';
import type { Depot } from './types';

/**
 * The "berlaku untuk" choice on an HR form (a shift, a holiday, a department, a bonus rule).
 *
 * HR may leave it empty, which means every depot. A franchise owner may not: their rows belong to a
 * depot they own, so the empty option is not offered and the first of their depots stands in for it.
 */
export function useHrDepotChoice(): {
  depots: Depot[];
  /** What the form sends: '' is every depot. */
  depotId: string;
  setDepotId: (id: string) => void;
  everywhere: boolean;
} {
  const { customer } = useAuth();
  const { depots } = useDepot();
  const [chosen, setDepotId] = useState('');
  const everywhere = mayTouchHrRow(customer?.role, null);
  return { depots, depotId: chosen || (everywhere ? '' : (depots[0]?.id ?? '')), setDepotId, everywhere };
}
