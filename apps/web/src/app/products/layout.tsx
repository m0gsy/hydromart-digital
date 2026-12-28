import type { Metadata } from 'next';

// The page is a client component and cannot declare its own search title. In Indonesian for the
// same reason as the root layout: it is resolved on the server, before any locale exists.
export const metadata: Metadata = {
  // i18n-ok: static route metadata.
  title: 'Galon isi ulang dan air kemasan',
  // i18n-ok: static route metadata.
  description: 'Lihat harga galon isi ulang dan air kemasan HYDROMART, lalu pesan dari depot terdekat. Diantar ke rumahmu.',
};

export default function ProductsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
