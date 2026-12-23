import { privacy as base } from '../id/privacy';

// English — mirrors the shape of id/privacy.ts (the source of truth for keys).
export const privacy: typeof base = {
  effective: 'Effective 23 December 2026',
  intro:
    'Hydromart respects your privacy. The Hydromart app and website are run by PT Indowater Air Minum, the owner of the Hydromart brand, as the controller of your personal data. This policy explains what personal data we collect, why, how long we keep it, and your rights under Indonesia’s Law No. 27 of 2022 on Personal Data Protection (UU PDP).',
  sections: [
    {
      heading: 'Promos and offers',
      body: 'If you have ordered from one of our depots, we occasionally send news about promotions from that depot — as a row in your in-app notification inbox, and as a device notification if you allowed one. The lawful basis is our legitimate interest in telling our own customers about a service they already use, not a separate marketing consent. You can stop it at any time under Account › Preferences › Promos & offers; it takes effect immediately and does not affect your order-status notifications. We do not sell or rent your data to third parties for their marketing.',
    },
    {
      heading: 'Data we collect',
      body: 'When you register and order: your name, phone number, email (optional), and delivery address. When an order is delivered, the courier captures proof of delivery — a hand-over photo, the recipient’s signature, the recipient’s name, and the GPS location and time of hand-over. If you open our site through a link or QR code that carries a campaign code (for example from an exhibition, a depot poster or an ad), that code is kept on your device and recorded with your signup or your franchise application. The code holds only the campaign’s name; it does not record which pages you opened.',
    },
    {
      heading: 'Device location',
      body: 'If you tap “Use my location” on the home screen, while saving an address, or at checkout, the app reads your device’s location — precise location (GPS) if allowed, so the courier finds the delivery point — and sends it to our servers to find the nearest depot and check its delivery range. The point is stored on your address and order. Location permission is optional: you can set the point yourself (coordinates or a Google Maps link). Location is read only when you tap, never in the background, is not shared with third parties or used for ads or analytics, is sent encrypted, and can be deleted on request with your account data.',
    },
    {
      heading: 'WhatsApp',
      body: 'Hydromart’s customer service WhatsApp number, 0811-151-921, is run by PT Hydromart Kelola Profesional, the operator of the Hydromart depots, as the controller of the conversations and notifications through that number. If you message that number, we keep your WhatsApp number, your WhatsApp profile name, the messages to and from you, and their times and delivery status, so that our customer service team can reply. The first replies come from an automatic menu that does not use AI; after that a customer service agent reads and replies. If you connect WhatsApp under Account in the app or at a depot counter (by sending a DAFTAR message), we record your permission and then send news about your orders, payments, and subscription to that number. Reply STOP at any time to stop receiving messages from us. The content of a conversation is deleted 90 days after the conversation is closed, and your number and conversations are deleted after 12 months without a message. The record of the notifications we send is kept for 180 days. Proof of your WhatsApp permission is kept for 3 years after its latest entry. A STOP request is kept so that we do not contact you again.',
    },
    {
      heading: 'How we use it',
      body: 'Data is used to process and deliver your orders, verify hand-over (proof of delivery), provide customer support, run points & rewards, and meet legal obligations. Proof of delivery is the lawful record that an order was received. Campaign codes are used to measure which promotions actually bring in customers and prospective franchise partners.',
    },
    {
      heading: 'Legal basis & consent',
      body: 'We process data based on your consent (given at registration and when the recipient signs for a delivery) and to perform your order. You may withdraw consent at any time; as a result we may be unable to continue certain services.',
    },
    {
      heading: 'Sharing & third-party recipients',
      body: 'Your order data is shared with the depot and courier handling it. Beyond that, some providers receive part of your data because they are the ones processing it for us, and this is the complete list. (1) BiznetGio NEO Object Storage (Jakarta and West Java, Indonesia) holds image files, namely proof-of-delivery photos and signatures and your profile photo, and the backup copies of our database. Since this policy took effect, backup copies are encrypted before they leave our server, and BiznetGio does not hold the key that opens them; older copies that were not encrypted leave the backup list within 14 days and are deleted for good within about 45 days. (2) Zenziva (Indonesia) receives your phone number and the message text in order to send OTP codes by SMS. (3) Google, through Firebase Cloud Messaging, receives your Android device token together with the title and body of every notification we send — so a line like “Your order is on its way” does pass through Google’s servers, and Google processes it outside Indonesia. (4) For browser notifications, the push service of your browser vendor (Google for Chrome, Mozilla for Firefox, and so on) relays our message, but the content is encrypted, so they learn only which device it went to, not what it said. Device notifications run only if you allow them; withdrawing that permission stops both the token and the notification text from reaching Google. (5) Sentry (servers in Germany, EU) receives application error reports: the error message, the stack trace showing where in our code it happened, the app version, and the address of the page you were on with anything after the question mark removed. Session replay and breadcrumbs are switched off, so what is on your screen — your name, address, phone number — is not sent. Because the report is sent from your device, Sentry sees your IP address as the sender. This means some of your technical data is processed outside Indonesia. (6) Backblaze (servers in the United States) holds a second backup copy of our database and image files, so that your data is not lost if the first provider fails. That copy is encrypted before it leaves our server, and Backblaze does not hold the key that opens it. Database copies there are deleted automatically about 60 days after they are made, and image file copies about 13 months after they are made. This means encrypted backup copies are stored outside Indonesia. (7) Meta, through the WhatsApp Business Platform, receives your WhatsApp number, your WhatsApp profile name, and every message to and from the number 0811-151-921, including the order news we send, because it is the one delivering those WhatsApp messages. Meta processes it outside Indonesia. None of the recipients above may use your data for their own purposes, and we do not sell or rent your personal data.',
    },
    {
      heading: 'Storage & retention',
      body: 'Account data is kept while your account is active. Proof-of-delivery data (photo, signature, recipient name, location) is kept for at most 12 months after hand-over, then deleted automatically. Photo/signature files in object storage are removed by a bucket lifecycle rule on the same schedule. A payment-proof photo you upload when paying is kept for at most 12 months after the payment, after which the file is deleted from object storage — the payment record itself is retained as a financial record, without the photo. If you apply for a franchise partnership through the public form, the name, WhatsApp number, and proposed-site location you enter are kept so we can review that application; rejected applications are deleted at most 24 months after the decision. A campaign code on your device stays until you clear the site’s or the app’s data; one recorded with your account or application lasts as long as that account or application, and is removed when your account is deleted.',
    },
    {
      heading: 'Activity log',
      body: 'To keep data secure and to check the money when a figure does not add up, our system records activity on accounts: what was done (for example placing an order, changing an address, or changing a phone number), when, from which internet address (IP), and from what type of device. For your account as a customer, the record holds only the kind of activity, its time, the internet address, the type of device, and the number or code that identifies the event (for example an order number); what you typed, such as a name, address, or phone number, is not stored with it. Work accounts of staff, couriers, and depot managers are recorded in more detail: adding, changing, deleting, opening, and downloading data, and for couriers their location points while on duty. Only authorised people can see the record: the Director, Head Office, and Super Admin; a depot head and their supervisors see only the changes at their own depot. The record is kept for 2 years. Records about money, prices, pay, and access rights are kept for 10 years because they are needed for financial checks and for legal reasons.',
    },
    {
      heading: 'Security',
      body: 'OTP codes and session tokens are stored hashed, connections are encrypted (HTTPS), and data access is restricted by role. No system is 100% secure, but we apply reasonable measures to protect your data.',
    },
    {
      heading: 'Your rights',
      body: 'You may access, correct, and request deletion of your personal data, withdraw consent, and object to certain processing. To exercise these rights, contact us below.',
    },
    {
      heading: 'Contact',
      body: 'Questions or requests about personal data: privacy@hydromart-digital.com, or by post to PT Indowater Air Minum, Jl. KH Noer Ali No. 1B, Jakasampurna, Bekasi Barat, Bekasi 17145. Requests about your WhatsApp data can go to the same email; we pass them to PT Hydromart Kelola Profesional.',
    },
  ],
};
