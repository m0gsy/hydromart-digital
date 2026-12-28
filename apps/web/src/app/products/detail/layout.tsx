import type { Metadata } from 'next';

// One address serves every product, told apart by ?id=. The root's self-canonical drops the
// query and would name all of them the same page, so this route declares none.
export const metadata: Metadata = { alternates: { canonical: null } };

export default function ProductDetailLayout({ children }: { children: React.ReactNode }) {
  return children;
}
