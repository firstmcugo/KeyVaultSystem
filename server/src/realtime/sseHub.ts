import type { Response } from 'express';
import type { StockUpdateEvent } from '../../../shared/types.js';
import { cacheGuard } from '../cache/cacheGuard.js';

const STOCK_PUBSUB_CHANNEL = 'kv:stock:updates';

class SseHub {
  private readonly clients = new Set<Response>();
  private subscribed = false;

  public async initPubSub(): Promise<void> {
    if (this.subscribed) return;
    this.subscribed = true;
    await cacheGuard.getProvider().subscribe(STOCK_PUBSUB_CHANNEL, (raw) => {
      this.writeToLocalClients(raw);
    });
  }

  public addClient(res: Response, initialEvent?: StockUpdateEvent): () => void {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    this.clients.add(res);

    if (initialEvent) {
      res.write(`event: stock\ndata: ${JSON.stringify(initialEvent)}\n\n`);
    }

    const heartbeat = setInterval(() => {
      try {
        res.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        cleanup();
      }
    }, 25_000);

    const cleanup = () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
    };

    return cleanup;
  }

  public async broadcastStockUpdate(event: StockUpdateEvent): Promise<void> {
    const serialized = JSON.stringify(event);
    try {
      await cacheGuard.getProvider().publish(STOCK_PUBSUB_CHANNEL, serialized);
    } catch {
      // Fallback to local delivery if pubsub fails
      this.writeToLocalClients(serialized);
    }
  }

  private writeToLocalClients(serializedPayload: string): void {
    const frame = `event: stock\ndata: ${serializedPayload}\n\n`;
    for (const client of this.clients) {
      try {
        client.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  public getClientCount(): number {
    return this.clients.size;
  }
}

export const sseHub = new SseHub();
