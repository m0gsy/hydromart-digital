/** W10: the server refuses a void of a sale from before the open shift, so do not offer it. */
export function soldBeforeShift(
  createdAt: string,
  shift: { status: string; openedAt: string } | null | undefined,
): boolean {
  if (!shift || shift.status !== 'OPEN') return false;
  return new Date(createdAt).getTime() < new Date(shift.openedAt).getTime();
}
