// Mirror of id/labels.ts — see there for what these words are for.
export const labels = {
  tier: { REGULAR: 'Regular', SILVER: 'Silver', GOLD: 'Gold', PLATINUM: 'Platinum' },
  risk: { HIGH: 'High risk', MEDIUM: 'Medium risk', LOW: 'Low risk' },
  itemType: { AIR: 'Water', GALON: 'Gallon', TUTUP: 'Cap', SEGEL: 'Seal', PRODUK: 'Product' },
  campaignStatus: {
    DRAFT: 'Draft',
    SENDING: 'Sending',
    SENT: 'Sent',
    COMPLETED_WITH_FAILURES: 'Finished, some failed',
    CANCELLED: 'Cancelled',
  },
  campaignChannel: { WHATSAPP: 'WhatsApp', IN_APP: 'In-app notification' },
  unnamed: {
    courier: 'Courier (name unavailable)',
    depot: 'Depot (name unavailable)',
    staff: 'Staff member (name unavailable)',
    product: 'Product (name unavailable)',
    promo: 'Promotion (name unavailable)',
  },
};
