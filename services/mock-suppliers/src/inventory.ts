export interface HotelInventoryItem {
  id: string;
  name: string;
  destination: string;
  pricePerNightVnd: number;
  currency: 'VND';
  availableRooms: number;
}

export interface FlightInventoryItem {
  id: string;
  airline: string;
  flightNumber: string;
  destination: string;
  departDate: string;
  returnDate: string;
  priceVnd: number;
  currency: 'VND';
  seatsAvailable: number;
}

interface FlightFixture {
  id: string;
  airline: string;
  flightNumber: string;
  destination: string;
  priceVnd: number;
  currency: 'VND';
  seatsAvailable: number;
}

const HOTEL_FIXTURES: readonly HotelInventoryItem[] = [
  {
    id: 'htl-dad-1',
    name: 'Furama Resort Danang',
    destination: 'DAD',
    pricePerNightVnd: 4_200_000,
    currency: 'VND',
    availableRooms: 12,
  },
  {
    id: 'htl-dad-2',
    name: 'Novotel Danang Premier',
    destination: 'DAD',
    pricePerNightVnd: 2_650_000,
    currency: 'VND',
    availableRooms: 18,
  },
  {
    id: 'htl-sgn-1',
    name: 'Park Hyatt Saigon',
    destination: 'SGN',
    pricePerNightVnd: 6_800_000,
    currency: 'VND',
    availableRooms: 8,
  },
  {
    id: 'htl-sgn-2',
    name: 'Liberty Central Saigon',
    destination: 'SGN',
    pricePerNightVnd: 1_950_000,
    currency: 'VND',
    availableRooms: 22,
  },
  {
    id: 'htl-han-1',
    name: 'Sofitel Legend Metropole Hanoi',
    destination: 'HAN',
    pricePerNightVnd: 7_200_000,
    currency: 'VND',
    availableRooms: 6,
  },
  {
    id: 'htl-han-2',
    name: 'Peridot Grand Luxury Boutique',
    destination: 'HAN',
    pricePerNightVnd: 3_100_000,
    currency: 'VND',
    availableRooms: 14,
  },
  {
    id: 'htl-bkk-1',
    name: 'Mandarin Oriental Bangkok',
    destination: 'BKK',
    pricePerNightVnd: 8_900_000,
    currency: 'VND',
    availableRooms: 9,
  },
  {
    id: 'htl-bkk-2',
    name: 'Grande Centre Point Sukhumvit',
    destination: 'BKK',
    pricePerNightVnd: 2_800_000,
    currency: 'VND',
    availableRooms: 20,
  },
  {
    id: 'htl-sin-1',
    name: 'Marina Bay Sands',
    destination: 'SIN',
    pricePerNightVnd: 12_500_000,
    currency: 'VND',
    availableRooms: 7,
  },
  {
    id: 'htl-sin-2',
    name: 'Village Hotel Bugis',
    destination: 'SIN',
    pricePerNightVnd: 3_900_000,
    currency: 'VND',
    availableRooms: 16,
  },
];

const FLIGHT_FIXTURES: readonly FlightFixture[] = [
  {
    id: 'flt-dad-1',
    airline: 'Vietnam Airlines',
    flightNumber: 'VN120',
    destination: 'DAD',
    priceVnd: 1_850_000,
    currency: 'VND',
    seatsAvailable: 24,
  },
  {
    id: 'flt-dad-2',
    airline: 'Vietjet Air',
    flightNumber: 'VJ632',
    destination: 'DAD',
    priceVnd: 1_250_000,
    currency: 'VND',
    seatsAvailable: 36,
  },
  {
    id: 'flt-sgn-1',
    airline: 'Vietnam Airlines',
    flightNumber: 'VN250',
    destination: 'SGN',
    priceVnd: 2_100_000,
    currency: 'VND',
    seatsAvailable: 18,
  },
  {
    id: 'flt-sgn-2',
    airline: 'Bamboo Airways',
    flightNumber: 'QH212',
    destination: 'SGN',
    priceVnd: 1_450_000,
    currency: 'VND',
    seatsAvailable: 28,
  },
  {
    id: 'flt-han-1',
    airline: 'Vietnam Airlines',
    flightNumber: 'VN216',
    destination: 'HAN',
    priceVnd: 2_250_000,
    currency: 'VND',
    seatsAvailable: 20,
  },
  {
    id: 'flt-han-2',
    airline: 'Vietjet Air',
    flightNumber: 'VJ148',
    destination: 'HAN',
    priceVnd: 1_390_000,
    currency: 'VND',
    seatsAvailable: 42,
  },
  {
    id: 'flt-bkk-1',
    airline: 'Thai Airways',
    flightNumber: 'TG565',
    destination: 'BKK',
    priceVnd: 3_850_000,
    currency: 'VND',
    seatsAvailable: 15,
  },
  {
    id: 'flt-bkk-2',
    airline: 'AirAsia',
    flightNumber: 'FD655',
    destination: 'BKK',
    priceVnd: 2_400_000,
    currency: 'VND',
    seatsAvailable: 30,
  },
  {
    id: 'flt-sin-1',
    airline: 'Singapore Airlines',
    flightNumber: 'SQ183',
    destination: 'SIN',
    priceVnd: 5_600_000,
    currency: 'VND',
    seatsAvailable: 12,
  },
  {
    id: 'flt-sin-2',
    airline: 'Scoot',
    flightNumber: 'TR305',
    destination: 'SIN',
    priceVnd: 2_950_000,
    currency: 'VND',
    seatsAvailable: 26,
  },
];

export const DEFAULT_CHECK_IN = '2026-06-01';
export const DEFAULT_CHECK_OUT = '2026-06-03';

export function searchHotels(destination: string): HotelInventoryItem[] {
  const normalized = destination.trim().toUpperCase();
  return HOTEL_FIXTURES.filter((item) => item.destination === normalized).map(
    (item) => ({ ...item }),
  );
}

export function searchFlights(
  destination: string,
  departDate: string,
  returnDate: string,
): FlightInventoryItem[] {
  const normalized = destination.trim().toUpperCase();
  return FLIGHT_FIXTURES.filter((item) => item.destination === normalized).map(
    (item) => ({
      ...item,
      departDate,
      returnDate,
    }),
  );
}

export function findHotelById(id: string): HotelInventoryItem | undefined {
  const match = HOTEL_FIXTURES.find((item) => item.id === id);
  return match ? { ...match } : undefined;
}

export function findFlightById(id: string): FlightInventoryItem | undefined {
  const match = FLIGHT_FIXTURES.find((item) => item.id === id);
  return match
    ? {
        ...match,
        departDate: DEFAULT_CHECK_IN,
        returnDate: DEFAULT_CHECK_OUT,
      }
    : undefined;
}
