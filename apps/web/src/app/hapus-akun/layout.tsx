import type { Metadata } from 'next';

// The page is a client component and cannot declare its own search title. In Indonesian for the
// same reason as the root layout: it is resolved on the server, before any locale exists.
export const metadata: Metadata = {
  // i18n-ok: static route metadata.
  title: 'Hapus akun',
  // i18n-ok: static route metadata.
  description: 'Cara menghapus akun HYDROMART, data yang dihapus, dan data yang tetap disimpan.',
};

export default function DeleteAccountLayout({ children }: { children: React.ReactNode }) {
  return children;
}
