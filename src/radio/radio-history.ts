import { DataSource } from 'typeorm';
import { ServiceUnavailableException } from '@nestjs/common';

export type RadioCategory = 'group' | 'direct' | 'emergency';
export type HistoryDetails = {
  organizationId: string; actorId: string; actorName: string;
  category: RadioCategory; peerId?: string; peerName?: string;
};

/** Metadata only. A granted floor does not prove voice was sent or heard. */
export class RadioHistory {
  constructor(private readonly db: DataSource) {}

  static missingTable(error: unknown) {
    const e = error as { code?: string; driverError?: { code?: string } } | null;
    return e?.code === '42P01' || e?.driverError?.code === '42P01';
  }

  async requireSchema() {
    const rows = await this.db.query("SELECT to_regclass('radio_transmissions') IS NOT NULL AS ready");
    if (!rows[0]?.ready) throw new ServiceUnavailableException('Radio history migration required. Contact the platform administrator.');
  }

  async reserve(id: string, details: HistoryDetails, expiresAt: number) {
    await this.db.query(
      `INSERT INTO radio_transmissions
        (id, organization_id, actor_id, actor_name, category, peer_id, peer_name, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, details.organizationId, details.actorId, details.actorName, details.category,
        details.peerId ?? null, details.peerName ?? null, new Date(expiresAt)]);
  }

  async granted(id: string) {
    await this.db.query('UPDATE radio_transmissions SET granted_at = now() WHERE id = $1 AND ended_at IS NULL', [id]);
  }

  async finish(id: string, reason: string) {
    await this.db.query(
      'UPDATE radio_transmissions SET ended_at = now(), end_reason = $2 WHERE id = $1 AND ended_at IS NULL',
      [id, reason]);
  }

  async list(organizationId: string, userId: string) {
    let rows: any[];
    try {
      rows = await this.db.query(
      `SELECT id, actor_name, category, peer_name, requested_at, granted_at, ended_at, expires_at, end_reason
       FROM radio_transmissions
       WHERE organization_id = $1 AND (category <> 'direct' OR actor_id = $2 OR peer_id = $2)
       ORDER BY requested_at DESC, id DESC LIMIT 100`, [organizationId, userId]);
    } catch (error) {
      if (RadioHistory.missingTable(error)) throw new ServiceUnavailableException('Radio history migration required. Contact the platform administrator.');
      throw error;
    }
    return rows.map((r: any) => ({
      id: r.id, actor: r.actor_name, category: r.category,
      timestamp: new Date(r.requested_at).toISOString(),
      contextLabel: r.category === 'direct' ? 'Private radio · To ' + r.peer_name : r.category === 'emergency' ? 'Emergency priority' : 'Society Security Net',
      summary: !r.granted_at ? (r.ended_at ? 'Speaking grant not confirmed' : 'Speaking request · outcome unconfirmed') :
        !r.ended_at ? (new Date(r.expires_at).getTime() <= Date.now() ? 'Floor expired · release unconfirmed' : 'Speaking permission granted') :
          'Speaking permission ended · ' + (r.end_reason === 'priority' ? 'Emergency interruption' :
            r.end_reason === 'released' ? 'Released' : r.end_reason === 'expired' ? 'Time limit' :
            r.end_reason === 'failed' ? 'Grant failed' : 'Connection ended'),
      durationSeconds: r.granted_at && r.ended_at
        ? Math.max(0, Math.round((new Date(r.ended_at).getTime() - new Date(r.granted_at).getTime()) / 1000)) : null,
    }));
  }
}