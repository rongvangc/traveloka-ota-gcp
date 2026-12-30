export type BookingType = 'hotel' | 'flight' | 'combo';

export type BookingStatus =
  | 'PENDING_PAYMENT'
  | 'CONFIRMED'
  | 'FULFILLED'
  | 'EXPIRED'
  | 'FAILED_COMPENSATED'
  | 'COMPENSATION_FAILED';

export interface VoucherMetadata {
  objectPath: string;
  textObjectPath: string;
  signature: string;
  signedUrl: string;
  issuedAt: string;
}

export interface OfferSnapshot {
  offerId: string;
  type: BookingType;
  destination: string;
  checkIn: string;
  checkOut: string;
  hotel?: Record<string, unknown>;
  flight?: Record<string, unknown>;
  totalPriceVnd: number;
  createdAt: string;
  expiresAt: string;
}

export interface BookingGuest {
  fullName: string;
  email: string;
  passportCiphertext: string;
  passportMasked: string;
}

export interface SupplierHolds {
  hotelHoldId?: string;
  flightHoldId?: string;
  hotelConfirmRef?: string;
  flightConfirmRef?: string;
}

export interface BookingRecord {
  bookingId: string;
  idempotencyKey: string;
  offerId: string;
  type: BookingType;
  status: BookingStatus;
  guest: BookingGuest;
  totalPriceVnd: number;
  supplierHolds: SupplierHolds;
  simulateFailure?: string | boolean;
  voucher?: VoucherMetadata;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface BookingEvent {
  eventId: string;
  eventType: 'booking.confirmed' | 'booking.cancelled';
  bookingId: string;
  bookingType: BookingType;
  occurredAt: string;
  traceparent?: string;
}

export interface SupplierFaultProfile {
  latencyMs?: number;
  errorRate?: number;
  forceHoldFail?: boolean;
}

export interface SupplierFaultConfig {
  hotel?: SupplierFaultProfile;
  flight?: SupplierFaultProfile;
}
