/** How long a copied secret stays on the clipboard. The toast says the same number. */
export const SECRET_ON_CLIPBOARD_MS = 60_000;

/**
 * F-029: copy something that opens a door (recovery codes, an API key), and take it back a minute later.
 * Every app on the phone can read the clipboard for as long as it is there.
 *
 * Rejects when the copy itself is refused, so the caller can say so. A browser only writes for the page in
 * front, so when the minute ends elsewhere (a password manager, most likely) it waits until this page is back,
 * and Safari and Firefox only while somebody is touching it, so there the first touch after that does it.
 */
export async function copySecret(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
  setTimeout(clear, SECRET_ON_CLIPBOARD_MS);
}

function clear() {
  navigator.clipboard.writeText('').then(stop, () => {
    window.addEventListener('focus', clear);
    window.addEventListener('pointerup', clear);
  });
}

function stop() {
  window.removeEventListener('focus', clear);
  window.removeEventListener('pointerup', clear);
}
