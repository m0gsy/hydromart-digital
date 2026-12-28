import type { Metadata } from 'next';

// The page is a client component and cannot declare its own search title. In Indonesian for the
// same reason as the root layout: it is resolved on the server, before any locale exists.
export const metadata: Metadata = {
  // i18n-ok: static route metadata.
  title: 'Bantuan dan cara pesan',
  // i18n-ok: static route metadata.
  description: 'Jawaban tentang pesanan, pengantaran, pembayaran, deposit galon, dan akun HYDROMART, serta cara menghubungi kami.',
};

export default function HelpLayout({ children }: { children: React.ReactNode }) {
  return children;
}
