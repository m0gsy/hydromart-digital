/**
 * What staff call an order (HM-...), for the screens and messages here that hold only its id:
 * the stock history, the "dipesan" list and the untracked-sale WhatsApp.
 *
 * Never throws: an order it cannot read is left out of the map, and the caller says so in
 * words instead of showing the id.
 */
export interface OrderNumbersPort {
  numbersOf(orderIds: readonly string[]): Promise<Map<string, string>>;
}
