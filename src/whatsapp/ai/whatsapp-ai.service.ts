import {
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { Redis } from 'ioredis';
import { WhatsAppService } from '../whatsapp.service';
import { whatsappAiConfig } from './ai.config';
import { GroqAnswerService } from './groq-answer.service';
import { ResidentAiContextService } from './resident-ai-context.service';

interface IncomingMessage {
  session: string;
  payload: {
    id: string;
    from: string;
    fromMe: false;
    body: string;
    timestamp: number;
    hasMedia?: boolean;
    type?: string;
  };
}
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');

@Injectable()
export class WhatsAppAiService implements OnModuleDestroy {
  private readonly logger = new Logger(WhatsAppAiService.name);
  private readonly pending = new Set<Promise<void>>();
  private admissions = 0;
  private stopping = false;

  constructor(
    @Inject('WHATSAPP_AI_REDIS') private readonly redis: Redis,
    private readonly whatsapp: WhatsAppService,
    private readonly context: ResidentAiContextService,
    private readonly groq: GroqAnswerService,
  ) {}

  private incoming(body: unknown): IncomingMessage | null {
    if (!body || typeof body !== 'object') return null;
    const message = body as IncomingMessage & { event?: unknown };
    const payload = message.payload;
    if (
      message.event !== 'message' ||
      message.session !== this.whatsapp.getProvider().getSessionName() ||
      !payload ||
      payload.fromMe !== false ||
      typeof payload.from !== 'string' ||
      !/^\d{5,20}@(c\.us|lid)$/.test(payload.from) ||
      typeof payload.id !== 'string' ||
      !payload.id ||
      payload.id.length > 300 ||
      typeof payload.body !== 'string' ||
      !payload.body.trim() ||
      payload.hasMedia === true ||
      (payload.type !== undefined &&
        !['chat', 'text'].includes(payload.type)) ||
      !Number.isFinite(payload.timestamp) ||
      payload.timestamp < Date.now() / 1000 - 600 ||
      payload.timestamp > Date.now() / 1000 + 60
    )
      return null;
    return message;
  }

  async accept(
    body: unknown,
  ): Promise<{ success: true; accepted?: true; deduplicated?: true }> {
    if (!whatsappAiConfig().enabled) return { success: true };
    const message = this.incoming(body);
    if (!message) return { success: true };
    const { session, payload } = message;
    const messageKey = `wa:ai:message:${hash(`${session}:${payload.from}:${payload.id}`)}`;
    const lockKey = `wa:ai:busy:${hash(`${session}:${payload.from}`)}`;
    const token = randomUUID();
    let locked = false;
    if (this.stopping || this.pending.size + this.admissions >= 8) {
      throw new ServiceUnavailableException(
        'WhatsApp assistant is busy or unavailable. Retry shortly.',
      );
    }
    this.admissions++;
    try {
      if (await this.redis.get(messageKey))
        return { success: true, deduplicated: true };
      locked = (await this.redis.set(lockKey, token, 'EX', 120, 'NX')) === 'OK';
      if (!locked) throw new Error('Busy');
      if (!(await this.redis.set(messageKey, '1', 'EX', 86400, 'NX'))) {
        await this.unlock(lockKey, token);
        return { success: true, deduplicated: true };
      }
    } catch {
      if (locked) await this.unlock(lockKey, token);
      throw new ServiceUnavailableException(
        'WhatsApp assistant is busy or unavailable. Retry shortly.',
      );
    } finally {
      this.admissions--;
    }
    // Only this transient task holds message text. Redis contains hashes, counters and locks.
    const task = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.process(message))
      .catch(() => {
        this.logger.warn('WhatsApp assistant processing unavailable');
      })
      .finally(async () => {
        await this.unlock(lockKey, token);
        this.pending.delete(task);
      });
    this.pending.add(task);
    return { success: true, accepted: true };
  }

  private async unlock(key: string, token: string): Promise<void> {
    try {
      await this.redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        1,
        key,
        token,
      );
    } catch {
      this.logger.warn('WhatsApp assistant lock release unavailable');
    }
  }

  private async allowed(sender: string): Promise<boolean> {
    const bucket = hash(sender);
    for (const [period, seconds, limit] of [
      ['minute', 60, 8],
      ['day', 86400, 100],
    ] as const) {
      const key = `wa:ai:rate:${period}:${bucket}:${Math.floor(Date.now() / (seconds * 1000))}`;
      const count = await this.redis.incr(key);
      if (count === 1) await this.redis.expire(key, seconds * 2);
      if (count > limit) return false;
    }
    return true;
  }

  private async process({ session, payload }: IncomingMessage): Promise<void> {
    const provider = this.whatsapp.getProvider();
    // Production assistant never uses the mock provider's retained message array.
    if (
      provider.getProviderName() !== 'waha' ||
      !(await this.allowed(`${session}:${payload.from}`))
    )
      return;
    if (payload.body.length > 2000) {
      await provider.sendMessage(
        payload.from,
        'Please keep your question under 2,000 characters.',
      );
      return;
    }
    const phone = await provider.resolvePhoneNumber?.(payload.from);
    if (!phone) {
      await provider.sendMessage(
        payload.from,
        'Your WhatsApp number could not be verified. Please contact your society office.',
      );
      return;
    }
    let resolved: Awaited<ReturnType<ResidentAiContextService['resolve']>>;
    try {
      resolved = await this.context.resolve(phone, payload.body);
    } catch {
      this.logger.warn('WhatsApp assistant resident lookup unavailable');
      await provider.sendMessage(
        payload.from,
        'Resident information is unavailable right now. Please try again shortly.',
      );
      return;
    }
    if ('reply' in resolved) {
      await provider.sendMessage(payload.from, resolved.reply);
      return;
    }
    const { scope, question } = resolved;
    if (!(await this.whatsapp.getOrgSettings(scope.organizationId)).isEnabled)
      return;
    let reply: string;
    if (!question || /^(hi|hello|hey|help|menu|reset|start)$/i.test(question)) {
      reply =
        'I am the SocietyOS AI assistant. How can I help?\n• What are my dues?\n• What is my complaint status?\n• Is the clubhouse available tomorrow?\n• What are the fitness center timings?\n• What is my booking status?\n• Show the latest five notices.';
    } else {
      try {
        reply = await this.groq.answer(
          question,
          scope.societyName,
          (tool, args) => this.context.read(scope, tool, args),
        );
      } catch {
        this.logger.warn('WhatsApp assistant answer unavailable');
        reply =
          'I could not answer right now. Please try again shortly, or check SocietyOS for your dues, complaints, amenities, bookings and notices.';
      }
    }
    if (
      !(await this.context.currentResident(scope)) ||
      !(await this.whatsapp.getOrgSettings(scope.organizationId)).isEnabled
    )
      return;
    const result = await provider.sendMessage(payload.from, reply);
    if (!result.success)
      this.logger.warn('WhatsApp assistant reply delivery unconfirmed');
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([...this.pending]);
    if (whatsappAiConfig().enabled) this.redis.disconnect();
  }
}
