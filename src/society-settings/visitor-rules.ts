import { BadRequestException } from '@nestjs/common';

export interface VisitorPolicyRule { id: string; type: string; autoApprove: string; maxDuration: string; photoReq: string; idReq: string; vehicleReq: string; allowedGates: string; status: string }
export interface DeliveryPartnerRule { id: string; name: string; type: string; allowedGate: string; hours: string; verification: string; push: string; status: string }
export interface VisitorRules { policies: VisitorPolicyRule[]; deliveryPartners: DeliveryPartnerRule[]; revision: number }
const policyFields: Record<string, string[] | null> = { id: null, type: null, autoApprove: ['Resident Approval Required','Pre-Approved Entry','Guard Discretion'], maxDuration: ['0-4 hr','4-12 hr','12-24 hr','24 hr+','Skip'], photoReq: ['Optional','Mandatory','No'], idReq: ['Optional','Mandatory','No'], vehicleReq: ['Mandatory if Vehicle','Optional','No'], allowedGates: null, status: ['Active','Inactive'] };
const partnerFields: Record<string, string[] | null> = { id: null, name: null, type: null, allowedGate: null, hours: ['06:00 AM - 11:00 PM','07:00 AM - 11:30 PM','08:00 AM - 09:00 PM','09:00 AM - 07:00 PM','24x7 Open'], verification: ['Auto PIN OTP','Resident Call Pre-Approved','ID + Waybill Verification','Guard Discretion'], push: ['Enabled','Disabled'], status: ['Active','Disabled'] };
function parseRows<T>(raw: unknown, fields: Record<string, string[] | null>, name: string): T[] {
  if (!Array.isArray(raw) || raw.length > 100) throw new BadRequestException('Invalid rule list (maximum 100)');
  const ids = new Set<string>(), names = new Set<string>();
  return raw.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).some(k => !Object.hasOwn(fields,k))) throw new BadRequestException('Invalid rule fields');
    const clean: Record<string,string> = {};
    for (const [key, choices] of Object.entries(fields)) {
      const value = row[key];
      if (typeof value !== 'string' || !value.trim() || value.length > 200 || (choices && !choices.includes(value))) throw new BadRequestException(`Invalid ${key}`);
      clean[key] = value.trim();
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(clean.id) || ids.has(clean.id) || names.has(clean[name].toLowerCase())) throw new BadRequestException('Duplicate or invalid rule identifier/name');
    ids.add(clean.id); names.add(clean[name].toLowerCase());
    return clean as T;
  });
}

// Once a society configures categories, only an active category can be used
// for a new visit. Legacy free-text purposes remain supported until configured.
export function assertNewVisitorCategory(rules: VisitorRules | undefined, purpose: string | undefined) {
  if (!rules?.policies.length) return;
  const match = rules.policies.find(p => p.type.toLowerCase() === (purpose || '').trim().toLowerCase());
  if (!match || match.status !== 'Active') throw new BadRequestException('Choose an active visitor category configured by your society');
}
export function parseVisitorRules(raw: unknown): VisitorRules {
  if (!raw || typeof raw !== 'object') throw new BadRequestException('Visitor rules required');
  const v = raw as Record<string,unknown>;
  if (!Number.isSafeInteger(v.revision) || Number(v.revision) < 0) throw new BadRequestException('Invalid revision');
  return { revision: Number(v.revision), policies: parseRows<VisitorPolicyRule>(v.policies, policyFields,'type'), deliveryPartners: parseRows<DeliveryPartnerRule>(v.deliveryPartners, partnerFields,'name') };
}