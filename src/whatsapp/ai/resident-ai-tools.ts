export const RESIDENT_AI_TOOLS = {
  get_my_dues:
    'Read my recorded unpaid maintenance dues, amounts and due dates.',
  get_my_complaints:
    'Read the latest complaints raised by me and their current statuses.',
  get_society_notices:
    'Read the latest five published society notices, newest first. Use for new, latest or upcoming notice requests; never reveal drafts or scheduled publications.',
  get_society_amenities:
    'Read society amenity details: clubhouse, fitness center/gym, pool, facilities, opening hours, capacity, fees and operating status. Optionally filter by amenity name or code.',
  check_amenity_availability:
    'Check whether an amenity such as the clubhouse is available on a date, optionally for a time slot. Use when resident wants to book. Returns reserved slots and free windows; does not create a booking.',
  get_my_amenity_bookings:
    'Read my own amenity/clubhouse bookings and approval statuses, optionally by amenity and date.',
} as const;
export type ResidentAiTool = keyof typeof RESIDENT_AI_TOOLS;
export type ResidentAiArguments = Record<string, string>;

interface ToolSchema {
  type: 'object';
  properties: Record<
    string,
    { type: 'string'; maxLength: number; description: string }
  >;
  required: string[];
  additionalProperties: false;
}
export function residentAiToolSchema(tool: ResidentAiTool): ToolSchema {
  const amenity = {
    type: 'string' as const,
    maxLength: 150,
    description:
      'Amenity name or code, for example Clubhouse or Fitness Center. Never a resident or society ID.',
  };
  const date = {
    type: 'string' as const,
    maxLength: 10,
    description:
      'Exact date YYYY-MM-DD in Asia/Kolkata. Resolve missing year to the next occurrence of the requested month/day.',
  };
  const slot = {
    type: 'string' as const,
    maxLength: 50,
    description:
      'Optional explicit time range, for example 18:00 - 19:00. Omit when no times were given.',
  };
  const properties =
    tool === 'check_amenity_availability'
      ? { amenity, date, slot }
      : tool === 'get_my_amenity_bookings'
        ? { amenity, date }
        : tool === 'get_society_amenities'
          ? { amenity }
          : {};
  return {
    type: 'object',
    properties: properties as ToolSchema['properties'],
    required: tool === 'check_amenity_availability' ? ['amenity', 'date'] : [],
    additionalProperties: false,
  };
}

export function parseResidentAiArguments(
  tool: ResidentAiTool,
  value: unknown,
): ResidentAiArguments {
  if (
    !Object.hasOwn(RESIDENT_AI_TOOLS, tool) ||
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value)
  )
    throw new Error('Invalid assistant tool arguments');
  const schema = residentAiToolSchema(tool);
  const result: ResidentAiArguments = {};
  for (const [key, text] of Object.entries(value)) {
    if (
      !Object.hasOwn(schema.properties, key) ||
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > schema.properties[key].maxLength ||
      Array.from(text).some((character) => character.charCodeAt(0) < 32)
    )
      throw new Error('Invalid assistant tool arguments');
    result[key] = text.trim();
  }
  if (schema.required.some((key) => !result[key]))
    throw new Error('Missing assistant tool arguments');
  if (
    result.date &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(result.date) ||
      !Number.isFinite(Date.parse(`${result.date}T00:00:00Z`)) ||
      new Date(`${result.date}T00:00:00Z`).toISOString().slice(0, 10) !==
        result.date)
  )
    throw new Error('Date must be a valid YYYY-MM-DD date');
  return result;
}
