// Bahasa Indonesia — words for the codes the server sends (GOLD, HIGH, AIR…), read through
// lib/code-labels.ts. One place, so every screen that shows a code says it the same way.
// Payment methods and statuses are not here: `hq.payments.unsettled.method` and
// `dashB.paymentRecon` already hold them. en/labels.ts mirrors this shape.
export const labels = {
  // MembershipTier. The insight dashboard keeps its own copy inside its lazy chunk.
  tier: { REGULAR: 'Reguler', SILVER: 'Perak', GOLD: 'Emas', PLATINUM: 'Platinum' },
  // ChurnRiskBand.
  risk: { HIGH: 'Risiko tinggi', MEDIUM: 'Risiko sedang', LOW: 'Risiko rendah' },
  // InventoryItemType.
  itemType: { AIR: 'Air', GALON: 'Galon', TUTUP: 'Tutup', SEGEL: 'Segel', PRODUK: 'Produk' },
  // CampaignStatus.
  campaignStatus: {
    DRAFT: 'Draf',
    SENDING: 'Sedang dikirim',
    SENT: 'Terkirim',
    COMPLETED_WITH_FAILURES: 'Selesai, sebagian gagal',
    CANCELLED: 'Dibatalkan',
  },
  // Campaign channel. WHATSAPP is only on old rows; IN_APP is what campaigns use now.
  campaignChannel: { WHATSAPP: 'WhatsApp', IN_APP: 'Notifikasi aplikasi' },
  // A person or a place whose name the screen could not read: words, never an id fragment.
  unnamed: {
    courier: 'Kurir (nama tidak tersedia)',
    depot: 'Depot (nama tidak tersedia)',
    staff: 'Staf (nama tidak tersedia)',
    product: 'Produk (nama tidak tersedia)',
    promo: 'Promo (nama tidak tersedia)',
  },
};
