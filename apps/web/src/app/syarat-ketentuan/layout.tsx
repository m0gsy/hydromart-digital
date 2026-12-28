import type { Metadata } from 'next';

// The page is a client component and cannot declare its own search title. In Indonesian for the
// same reason as the root layout: it is resolved on the server, before any locale exists.
export const metadata: Metadata = {
  // i18n-ok: static route metadata.
  title: 'Ketentuan layanan',
  // i18n-ok: static route metadata.
  description: 'Ketentuan layanan pemesanan air minum lewat aplikasi dan situs HYDROMART.',
};

export default function TermsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
