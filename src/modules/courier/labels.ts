import type { CourierProvider } from '../../generated/prisma/enums.js';

/** Names shown to staff and customers. MANUAL shipments show the carrier staff typed instead. */
export const COURIER_LABEL: Record<CourierProvider, string> = {
  MOCK: 'Test courier',
  PATHAO: 'Pathao',
  STEADFAST: 'Steadfast',
  REDX: 'RedX',
  MANUAL: 'Other courier',
};

export function shipmentCarrier(s: {
  courier: CourierProvider;
  carrierName: string | null;
}): string {
  return s.courier === 'MANUAL'
    ? (s.carrierName ?? COURIER_LABEL.MANUAL)
    : COURIER_LABEL[s.courier];
}
