import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

/**
 * W1/W6/W9: the till asks every sale how the goods leave, how the buyer pays and (pick-up with
 * galon) how many empties came back, and assumes none of it. Safe to call twice.
 */
export async function chooseTerms(opts: { method?: string; deliver?: boolean } = {}) {
  await userEvent.click(
    screen.getByTestId(opts.deliver ? 'counter-mode-deliver' : 'counter-mode-pickup'),
  );
  const method = opts.method ?? 'Tunai';
  const btn = screen.queryByRole('button', { name: method });
  if (btn) await userEvent.click(btn);
  const empties = document.getElementById('wi-empties') as HTMLInputElement | null;
  if (empties && empties.value === '') await userEvent.type(empties, '0');
}
