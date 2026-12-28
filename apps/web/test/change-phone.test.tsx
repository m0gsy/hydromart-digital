// @vitest-environment jsdom
/*
 * K1.4 — the number is the login identity and the one thing nobody could change. The
 * screen half: two steps, and a second step that sends only the code. Sending the number
 * again would mean a proof of one number could be spent on another, and this file is what
 * says the screen does not.
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), patch: vi.fn() }));
const authMock = vi.hoisted(() => ({ signOut: vi.fn() }));
const toastMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/api', () => ({
  api: apiMock,
  ApiError: class extends Error {
    constructor(
      public status: number,
      message: string,
      public code?: string,
    ) {
      super(message);
    }
  },
  uploadFile: vi.fn(),
}));
vi.mock('@/lib/auth-context', () => ({
  useAuth: () => ({
    customer: { id: 'u-1', phone: '+6281234567890' },
    session: {},
    signIn: vi.fn(),
    signOut: authMock.signOut,
    ready: true,
  }),
}));
vi.mock('@/components/toast', () => ({ useToast: () => ({ toast: toastMock }) }));

import { ApiError } from '@/lib/api';
import { LocaleProvider } from '@/lib/locale-context';
import { ChangePhone } from '@/app/account/edit/change-phone';

const open = () =>
  fireEvent.click(screen.getByRole('button', { name: /ganti nomor|change number/i }));
const click = (re: RegExp) => fireEvent.click(screen.getByRole('button', { name: re }));

function renderIt() {
  return render(
    <LocaleProvider>
      <ChangePhone currentPhone="+6281234567890" />
    </LocaleProvider>,
  );
}

const SENT = { phoneMasked: '+6289***210', oldPhoneMasked: '+6281***890', oldCodeSent: true, appCodeAccepted: false };
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const OLD_CODE = /kode dari nomor lama|code from the old number/i;

/** Walks the flow to the point where the codes have been sent. */
async function reachCodeStep(sent = SENT) {
  apiMock.post.mockResolvedValueOnce(sent);
  renderIt();
  open();
  fireEvent.change(screen.getByLabelText(/nomor hp baru|new phone number/i), {
    target: { value: '089876543210' },
  });
  click(/kirim kode|send code/i);
  await screen.findByLabelText(/kode dari nomor baru|code from the new number/i);
}

beforeEach(() => {
  apiMock.post.mockReset();
  authMock.signOut.mockReset();
  toastMock.mockReset();
});
afterEach(() => vi.clearAllMocks());

describe('K1.4 · changing the login identity', () => {
  it('shows the number and says out loud that it is the login', () => {
    renderIt();

    expect(screen.getByText('+6281234567890')).toBeTruthy();
    expect(screen.getByText(/dipakai untuk masuk|sign in with/i)).toBeTruthy();
  });

  it('sends a code to the new number and does not ask for the code before then', async () => {
    apiMock.post.mockResolvedValueOnce(SENT);
    renderIt();
    open();

    expect(screen.queryByLabelText(/kode dari nomor baru|code from the new number/i)).toBeNull();
    fireEvent.change(screen.getByLabelText(/nomor hp baru|new phone number/i), {
      target: { value: '089876543210' },
    });
    click(/kirim kode|send code/i);

    await waitFor(() => expect(apiMock.post).toHaveBeenCalled());
    expect(apiMock.post.mock.calls[0]![0]).toBe('/auth/api/v1/auth/me/phone');
    expect(apiMock.post.mock.calls[0]![1]).toEqual({ phone: '089876543210' });
  });

  it('names both masked destinations the server reports, not what was typed', async () => {
    await reachCodeStep();

    expect(screen.getByText(/\+6289\*\*\*210/)).toBeTruthy();
    expect(screen.getByText(/\+6281\*\*\*890/)).toBeTruthy();
  });

  /*
   * The one that matters. The confirm request carries ONLY the codes: the destination lives
   * on the server's stored challenge, and a code proves control of wherever it was
   * delivered. A screen that sent the number again would be handing the server a second,
   * unproved answer to the same question.
   */
  it('confirms with the two codes alone — never with the number again', async () => {
    await reachCodeStep();
    apiMock.post.mockResolvedValueOnce({ id: 'u-1', phone: '+6289876543210' });

    fireEvent.change(screen.getByLabelText(/kode dari nomor baru|code from the new number/i), {
      target: { value: '123456' },
    });
    type(OLD_CODE, '654321');
    click(/konfirmasi ganti nomor|confirm the change/i);

    await waitFor(() => expect(apiMock.post).toHaveBeenCalledTimes(2));
    expect(apiMock.post.mock.calls[1]![0]).toBe('/auth/api/v1/auth/me/phone/confirm');
    expect(apiMock.post.mock.calls[1]![1]).toEqual({ code: '123456', oldCode: '654321' });
    expect(apiMock.post.mock.calls[1]![1]).not.toHaveProperty('phone');
  });

  // The server revokes every session on success, this one included. A screen that stayed
  // signed in would hold a token the server has already thrown away.
  it('signs out locally once the change lands', async () => {
    await reachCodeStep();
    apiMock.post.mockResolvedValueOnce({ id: 'u-1' });

    fireEvent.change(screen.getByLabelText(/kode dari nomor baru|code from the new number/i), {
      target: { value: '123456' },
    });
    type(OLD_CODE, '654321');
    click(/konfirmasi ganti nomor|confirm the change/i);

    await waitFor(() => expect(authMock.signOut).toHaveBeenCalled());
    expect(toastMock).toHaveBeenCalledWith(
      expect.stringMatching(/berhasil diganti|has been changed/i),
      'success',
    );
  });

  it('stays on the code step and says why when the code is refused', async () => {
    await reachCodeStep();
    apiMock.post.mockRejectedValueOnce(new Error('nope'));

    fireEvent.change(screen.getByLabelText(/kode dari nomor baru|code from the new number/i), {
      target: { value: '000000' },
    });
    type(OLD_CODE, '654321');
    click(/konfirmasi ganti nomor|confirm the change/i);

    expect(
      await screen.findByText(/gagal mengganti nomor|could not change the number/i),
    ).toBeTruthy();
    expect(authMock.signOut).not.toHaveBeenCalled();
    expect(screen.getByLabelText(/kode dari nomor baru|code from the new number/i)).toBeTruthy();
  });

  it('refuses to spend a request on an empty number', async () => {
    renderIt();
    open();

    click(/kirim kode|send code/i);

    expect(
      await screen.findByText(/isi nomor hp barunya|enter the new phone number/i),
    ).toBeTruthy();
    expect(apiMock.post).not.toHaveBeenCalled();
  });

  it('refuses to confirm with an empty code', async () => {
    await reachCodeStep();

    click(/konfirmasi ganti nomor|confirm the change/i);

    expect(await screen.findByText(/isi kode yang dikirim|enter the code sent/i)).toBeTruthy();
    expect(apiMock.post).toHaveBeenCalledTimes(1);
  });

  it('F-002: asks for the code from the old number before it sends anything', async () => {
    await reachCodeStep();
    type(/kode dari nomor baru|code from the new number/i, '123456');
    click(/konfirmasi ganti nomor|confirm the change/i);

    expect(await screen.findByText(/dikirim ke nomor lamamu|sent to your old number/i)).toBeTruthy();
    expect(apiMock.post).toHaveBeenCalledTimes(1);
    // Nobody is offered an authenticator they do not have; they are told who can help.
    expect(screen.queryByRole('button', { name: /autentikator|authenticator/i })).toBeNull();
    expect(screen.getByText(/minta hr|ask hr/i)).toBeTruthy();
  });

  it('F-002: puts a refusal beside the code it is about', async () => {
    await reachCodeStep();
    type(/kode dari nomor baru|code from the new number/i, '123456');
    type(OLD_CODE, '000000');
    apiMock.post.mockRejectedValueOnce(new ApiError(422, 'Kode lama salah', 'AUTH_OLD_PHONE_CODE_INVALID'));
    click(/konfirmasi ganti nomor|confirm the change/i);

    const refusal = await screen.findByText('Kode lama salah');
    expect(refusal.parentElement!.contains(screen.getByLabelText(OLD_CODE))).toBe(true);
  });

  it('F-002: takes the authenticator when the old number is gone', async () => {
    await reachCodeStep({ ...SENT, appCodeAccepted: true });
    type(/kode dari nomor baru|code from the new number/i, '123456');
    type(OLD_CODE, '111111');
    click(/autentikator|authenticator/i);
    apiMock.post.mockResolvedValueOnce({ id: 'u-1' });
    type(/kode autentikator|authenticator or recovery/i, 'abcde fghij');
    click(/konfirmasi ganti nomor|confirm the change/i);

    await waitFor(() => expect(authMock.signOut).toHaveBeenCalled());
    expect(apiMock.post.mock.calls[1]![1]).toEqual({ code: '123456', appCode: 'abcdefghij' });
  });

  it('F-002: goes straight to the authenticator when the old number refused its SMS', async () => {
    await reachCodeStep({ ...SENT, appCodeAccepted: true, oldCodeSent: false });
    expect(screen.queryByLabelText(OLD_CODE)).toBeNull();
    expect(screen.getByLabelText(/kode autentikator|authenticator or recovery/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /pakai kode dari nomor lama|use the code from the old/i })).toBeNull();
  });

  it.each(['AUTH_OTP_MAX_ATTEMPTS', 'AUTH_OTP_EXPIRED', 'AUTH_PHONE_TAKEN'])(
    'F-002: goes back to the number after %s, which these codes cannot survive',
    async (refused) => {
      await reachCodeStep();
      type(/kode dari nomor baru|code from the new number/i, '123456');
      type(OLD_CODE, '000000');
      apiMock.post.mockRejectedValueOnce(new ApiError(429, 'Minta kode baru', refused));
      click(/konfirmasi ganti nomor|confirm the change/i);

      expect(await screen.findByText('Minta kode baru')).toBeTruthy();
      expect(screen.getByLabelText(/nomor hp baru|new phone number/i)).toHaveProperty('value', '089876543210');
      apiMock.post.mockResolvedValueOnce(SENT);
      click(/kirim kode|send code/i);
      expect(await screen.findByLabelText(OLD_CODE)).toHaveProperty('value', '');
    },
  );

  it('Enter on a button is that button, and in a field it is the main one', async () => {
    await reachCodeStep({ ...SENT, appCodeAccepted: true });
    // fireEvent answers false when the handler stopped the key: a button must keep its own Enter.
    expect(fireEvent.keyDown(screen.getByRole('button', { name: /autentikator|authenticator/i }), { key: 'Enter' })).toBe(true);
    expect(fireEvent.keyDown(screen.getByRole('button', { name: /^batal$|^cancel$/i }), { key: 'Enter' })).toBe(true);
    expect(screen.queryByText(/isi kode yang dikirim|enter the code sent/i)).toBeNull();
    expect(fireEvent.keyDown(screen.getByLabelText(OLD_CODE), { key: 'Enter' })).toBe(false);
    expect(await screen.findByText(/isi kode yang dikirim|enter the code sent/i)).toBeTruthy();
  });

  it('says the send failed rather than moving on to a code that was never sent', async () => {
    apiMock.post.mockRejectedValueOnce(new Error('taken'));
    renderIt();
    open();
    fireEvent.change(screen.getByLabelText(/nomor hp baru|new phone number/i), {
      target: { value: '089876543210' },
    });
    click(/kirim kode|send code/i);

    expect(await screen.findByText(/gagal mengirim kode|could not send a code/i)).toBeTruthy();
    expect(screen.queryByLabelText(/kode dari nomor baru|code from the new number/i)).toBeNull();
  });

  it('cancelling puts everything back, including a half-typed number', async () => {
    await reachCodeStep();

    click(/^batal$|^cancel$/i);
    open();

    expect(screen.getByLabelText(/nomor hp baru|new phone number/i)).toHaveProperty('value', '');
  });
});
