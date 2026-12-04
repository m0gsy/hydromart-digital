/** Display name of a depot (any state), for the audit trail's readable target. Null = unknown. */
export interface DepotNamePort {
  nameOf(depotId: string): Promise<string | null>;
}
