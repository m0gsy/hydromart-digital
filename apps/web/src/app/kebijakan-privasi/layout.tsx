import type { Metadata } from 'next';

// The page is a client component and cannot declare its own search title. In Indonesian for the
// same reason as the root layout: it is resolved on the server, before any locale exists.
export const metadata: Metadata = {
  // i18n-ok: static route metadata.
  title: 'Kebijakan privasi',
  // i18n-ok: static route metadata.
  description: 'Data pribadi apa yang dikumpulkan HYDROMART, untuk apa dipakai, dan hak kamu atas data itu.',
};

export default function PrivacyPolicyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
