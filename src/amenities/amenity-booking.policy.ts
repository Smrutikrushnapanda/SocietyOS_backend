import { BadRequestException } from '@nestjs/common';
import type { Amenity } from '../database/entities/amenity.entity';

export function amenityBookingDates(from: string, to: string): string[] {
  const valid = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00.000Z`))
    && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
  if (!valid(from) || !valid(to) || from > to) throw new BadRequestException('Invalid booking date range');
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const count = (Date.parse(`${to}T00:00:00.000Z`) - start) / 86400000 + 1;
  if (count > 62) throw new BadRequestException('Booking range cannot exceed 62 days');
  return Array.from({ length: count }, (_, index) => new Date(start + index * 86400000).toISOString().slice(0, 10));
}

export function amenitySlotRange(slot: string): [number, number] {
  const match = slot.match(
    /^(\d{1,2}):(\d{2})\s*(AM|PM)?\s*[-–]\s*(\d{1,2}):(\d{2})\s*(AM|PM)?$/i,
  );
  if (!match)
    throw new BadRequestException(
      'Use a time range such as 06:00 AM - 08:00 AM',
    );
  const minutes = (hour: string, minute: string, period?: string) => {
    let h = Number(hour);
    const m = Number(minute);
    if (m > 59 || (period ? h < 1 || h > 12 : h > 23))
      throw new BadRequestException('Invalid booking time');
    if (period) h = (h % 12) + (period.toUpperCase() === 'PM' ? 12 : 0);
    return h * 60 + m;
  };
  const start = minutes(match[1], match[2], match[3]);
  const end = minutes(match[4], match[5], match[6]);
  if (end <= start)
    throw new BadRequestException('Booking end time must be after start time');
  return [start, end];
}

export function amenitySlotMinutes(value: string): number | null {
  const duration = value?.match(
    /^(\d+(?:\.\d+)?)\s*(mins?|minutes?|hrs?|hours?)$/i,
  );
  return duration
    ? Number(duration[1]) * (/^(hr|hour)/i.test(duration[2]) ? 60 : 1)
    : null;
}

export function validateAmenityTiming(
  amenity: Pick<Amenity, 'open_time' | 'close_time' | 'slot_duration'>,
  slot: string,
): void {
  const [start, end] = amenitySlotRange(slot);
  if (amenity.open_time && amenity.close_time) {
    const [open, close] = amenitySlotRange(
      `${amenity.open_time.slice(0, 5)} - ${amenity.close_time.slice(0, 5)}`,
    );
    if (start < open || end > close)
      throw new BadRequestException(
        'Booking must be within amenity operating hours',
      );
  }
  const minutes = amenitySlotMinutes(amenity.slot_duration);
  if (minutes !== null && end - start !== minutes)
    throw new BadRequestException(
      'Booking must match the configured slot duration',
    );
}
