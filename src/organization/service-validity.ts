import { BadRequestException } from '@nestjs/common';

export type ServicePlan = '6_MONTHS' | '12_MONTHS' | 'CUSTOM';

export function indiaToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export function remainingDays(end: string, today = indiaToday()): number {
  return Math.round((Date.parse(end + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
}
export function serviceEnd(plan: ServicePlan, start: string, custom?: string): string {
  if (plan === 'CUSTOM') {
    if (!custom || !/^\d{4}-\d{2}-\d{2}$/.test(custom) || !Number.isFinite(Date.parse(custom)) || new Date(custom + 'T00:00:00Z').toISOString().slice(0,10) !== custom || custom < start) throw new BadRequestException('Choose a valid end date on or after the service start.');
    return custom;
  }
  if (plan !== '6_MONTHS' && plan !== '12_MONTHS') throw new BadRequestException('Choose a valid service duration.');
  const date = new Date(start + 'T00:00:00Z');
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + (plan === '6_MONTHS' ? 6 : 12));
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.toISOString().slice(0,10);
}
