export const DELIVERY_TOKENS = {
  DeliveryRepository: Symbol('DeliveryRepository'),
  ShiftRepository: Symbol('ShiftRepository'),
  IncidentRepository: Symbol('IncidentRepository'),
  SettlementRepository: Symbol('SettlementRepository'),
  OrderCoordination: Symbol('OrderCoordination'),
  CashCollection: Symbol('CashCollection'),
  CourierPayout: Symbol('CourierPayout'),
  Rating: Symbol('Rating'),
  DepotLocation: Symbol('DepotLocation'),
  OrderPayment: Symbol('OrderPayment'),
  OrderLookup: Symbol('OrderLookup'),
  OpsNotifier: Symbol('OpsNotifier'),
  CustomerNotification: Symbol('CustomerNotification'),
  EventPublisher: Symbol('EventPublisher'),
  /** AAS-11: the raw HTTP send to admin-service; EventPublisher is the outbox in front of it. */
  EventTransport: Symbol('EventTransport'),
  EventOutbox: Symbol('EventOutbox'),
  Storage: Symbol('Storage'),
  /** F-005: what Google Play says about the courier's phone, asked through crm-service. */
  DeviceIntegrity: Symbol('DeviceIntegrity'),
  /** HD-11: the count behind the AI web's "waiting for your decision". */
  /** HD-6 H3: delivered and failed counts for the AI read API. */
  AiDeliveryRepository: Symbol('AiDeliveryRepository'),
  PendingApprovalsReader: Symbol('PendingApprovalsReader'),
  /** Account id -> display name through auth-service; decoration only, absent in tests. */
  AccountNames: Symbol('AccountNameResolver'),
} as const;
