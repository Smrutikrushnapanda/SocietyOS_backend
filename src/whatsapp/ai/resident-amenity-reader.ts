import type { DataSource } from 'typeorm';
import { In, IsNull } from 'typeorm';
import { Amenity } from '../../database/entities/amenity.entity';
import { AmenityBooking } from '../../database/entities/amenity-booking.entity';
import {
  amenitySlotMinutes,
  amenitySlotRange,
  validateAmenityTiming,
} from '../../amenities/amenity-booking.policy';
import { societyCalendarDate } from '../../maintenance/late-charge.policy';
import type { ResidentAiArguments } from './resident-ai-tools';

type AmenityTool =
  | 'get_society_amenities'
  | 'check_amenity_availability'
  | 'get_my_amenity_bookings';
const clean = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
const aliases = [
  [
    'clubhouse',
    'communityhall',
    'communitycenter',
    'communitycentre',
    'banquethall',
    'functionhall',
  ],
  ['fitnesscenter', 'fitnesscentre', 'gym', 'gymnasium'],
  ['swimmingpool', 'pool'],
];
const time = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const details = (amenity: Amenity) => ({
  name: amenity.name,
  code: amenity.code,
  category: amenity.category,
  description: amenity.description?.slice(0, 1500),
  location: amenity.location,
  capacity: amenity.capacity,
  opensAt: amenity.open_time,
  closesAt: amenity.close_time,
  slotDuration: amenity.slot_duration,
  currency: 'INR',
  bookingFee: String(amenity.price),
  guestFee: String(amenity.guest_fee),
  status: amenity.status,
  statusText: amenity.status_text,
});

function matchingAmenities(rows: Amenity[], name: string): Amenity[] {
  const query = clean(name);
  const exact = rows.filter((row) =>
    [row.name, row.code].some((value) => clean(value) === query),
  );
  if (exact.length) return exact;
  const family = aliases.find((group) => group.includes(query));
  const related = family
    ? rows.filter((row) =>
        family.some(
          (alias) =>
            clean(row.name).includes(alias) || clean(row.code) === alias,
        ),
      )
    : [];
  if (related.length) return related;
  return query.length >= 3
    ? rows.filter((row) => clean(row.name).includes(query))
    : [];
}

export async function readResidentAmenity(
  source: DataSource,
  scope: { organizationId: string; residentId: string },
  tool: AmenityTool,
  args: ResidentAiArguments,
): Promise<unknown> {
  const asOf = new Date().toISOString();
  let amenity: Amenity | undefined;
  if (tool !== 'get_my_amenity_bookings' || args.amenity) {
    const [rows, total] = await source.getRepository(Amenity).findAndCount({
      where: { organization_id: scope.organizationId },
      select: {
        id: true,
        name: true,
        code: true,
        category: true,
        description: true,
        location: true,
        capacity: true,
        open_time: true,
        close_time: true,
        slot_duration: true,
        price: true,
        guest_fee: true,
        status: true,
        status_text: true,
      },
      order: { name: 'ASC', id: 'ASC' },
      take: 50,
    });
    if (tool === 'get_society_amenities' && !args.amenity)
      return {
        asOf,
        totalRecords: total,
        truncated: total > rows.length,
        amenities: rows.map(details),
      };
    const found = matchingAmenities(rows, args.amenity);
    if (found.length !== 1)
      return {
        asOf,
        error: found.length
          ? 'Several amenities match. Ask for the exact facility name or code.'
          : 'No matching amenity was found in your society.',
        options: (found.length ? found : rows)
          .slice(0, 10)
          .map((row) => ({ name: row.name, code: row.code })),
        truncated: total > rows.length,
      };
    amenity = found[0];
    if (tool === 'get_society_amenities')
      return { asOf, amenities: [details(amenity)] };
  }
  if (tool === 'get_my_amenity_bookings') {
    const [rows, total] = await source
      .getRepository(AmenityBooking)
      .findAndCount({
        where: {
          organization_id: scope.organizationId,
          resident_id: scope.residentId,
          ...(amenity ? { amenity_id: amenity.id } : {}),
          ...(args.date ? { date: args.date } : {}),
        },
        select: {
          amenity: true,
          date: true,
          slot: true,
          status: true,
          guests: true,
          updated_at: true,
        },
        order: { created_at: 'DESC', id: 'DESC' },
        take: 10,
      });
    return {
      asOf,
      totalRecords: total,
      truncated: total > rows.length,
      bookings: rows.map((row) => ({
        amenity: row.amenity,
        date: row.date,
        slot: row.slot,
        status: row.status,
        guests: row.guests,
        updatedAt: row.updated_at,
      })),
    };
  }
  if (!amenity) return { error: 'Please specify an amenity name.' };
  const base = {
    asOf,
    amenity: details(amenity),
    date: args.date,
    timeZone: 'Asia/Kolkata',
    bookingCreated: false,
    nextStep:
      'Confirm a booking request in SocietyOS. Availability is a snapshot; no slot has been reserved.',
  };
  if (args.date < societyCalendarDate())
    return {
      ...base,
      status: 'past_date',
      reason: 'Choose a current or future date for booking availability.',
    };
  if (amenity.status !== 'Active')
    return {
      ...base,
      status: 'closed',
      reason:
        'Amenity is currently marked closed. Check with society office for reopening.',
    };
  let hours: [number, number];
  let requested: [number, number] | undefined;
  try {
    hours = amenitySlotRange(
      `${amenity.open_time.slice(0, 5)} - ${amenity.close_time.slice(0, 5)}`,
    );
    if (args.slot) {
      validateAmenityTiming(amenity, args.slot);
      requested = amenitySlotRange(args.slot);
    }
  } catch (error) {
    return {
      ...base,
      status: args.slot ? 'invalid_slot' : 'unknown',
      reason:
        error instanceof Error
          ? error.message
          : 'Operating hours could not be verified.',
    };
  }
  const bookings = source.getRepository(AmenityBooking);
  // A name-only legacy record cannot establish a facility identity; don't declare it free.
  const unlinked = await bookings.existsBy({
    organization_id: scope.organizationId,
    amenity_id: IsNull(),
    amenity: amenity.name,
    date: args.date,
    status: In(['Pending', 'Approved']),
  });
  if (unlinked)
    return {
      ...base,
      status: 'unknown',
      reason:
        'An unlinked booking needs society office verification before availability can be confirmed.',
    };
  const [rows, total] = await bookings.findAndCount({
    where: {
      organization_id: scope.organizationId,
      amenity_id: amenity.id,
      date: args.date,
      status: In(['Pending', 'Approved']),
    },
    select: { slot: true, status: true },
    order: { slot: 'ASC', id: 'ASC' },
    take: 200,
  });
  if (total > rows.length)
    return {
      ...base,
      status: 'unknown',
      reason: 'Booking records need society office verification.',
    };
  let busy: Array<[number, number]>;
  try {
    busy = rows.map((row) => amenitySlotRange(row.slot));
  } catch {
    return {
      ...base,
      status: 'unknown',
      reason:
        'An existing booking has an unrecognized time slot. Contact society office.',
    };
  }
  const occupiedSlots = rows.map((row) => ({
    slot: row.slot,
    status: row.status,
  }));
  if (requested) {
    const [start, end] = requested;
    const conflicts = busy.filter(
      ([from, to]) => start < to && end > from,
    ).length;
    return {
      ...base,
      requestedSlot: args.slot,
      status: conflicts ? 'booked' : 'available',
      occupiedSlots,
    };
  }
  const duration = amenitySlotMinutes(amenity.slot_duration);
  if (
    duration !== null &&
    (!Number.isFinite(duration) || duration <= 0 || !Number.isInteger(duration))
  )
    return {
      ...base,
      status: 'unknown',
      occupiedSlots,
      reason: 'Configured booking slot duration could not be verified.',
    };
  const ranges = busy
    .map(([from, to]): [number, number] => [
      Math.max(hours[0], from),
      Math.min(hours[1], to),
    ])
    .filter(([from, to]) => from < to)
    .sort((a, b) => a[0] - b[0]);
  const free: Array<[number, number]> = [];
  let cursor = hours[0];
  for (const [from, to] of ranges) {
    if (from > cursor) free.push([cursor, from]);
    cursor = Math.max(cursor, to);
  }
  if (cursor < hours[1]) free.push([cursor, hours[1]]);
  const freeWindows = free
    .filter(([from, to]) => to - from >= (duration ?? 1))
    .map(([from, to]) => `${time(from)} - ${time(to)}`);
  return {
    ...base,
    status: freeWindows.length
      ? ranges.length
        ? 'partially_booked'
        : 'available'
      : 'fully_booked',
    occupiedSlots,
    freeWindows,
    requiredSlotMinutes: duration,
  };
}
