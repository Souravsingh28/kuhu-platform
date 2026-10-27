import { EventEmitter } from "node:events";

/**
 * In-process domain event bus. The realtime hub listens here so that payment, role, membership
 * and moderation changes immediately re-validate open sockets.
 */
export interface BusEvents {
  "entitlements:changed": [userId: string | null];
  "notification": [userId: string, payload: Record<string, unknown>];
  "user:sessions-revoked": [userId: string];
  "room:message": [roomId: string, message: Record<string, unknown>];
  "room:message-updated": [roomId: string, message: Record<string, unknown>];
  "room:changed": [roomId: string];
}

class Bus extends EventEmitter {
  emitEvent<K extends keyof BusEvents>(name: K, ...args: BusEvents[K]) { return this.emit(name, ...args); }
  onEvent<K extends keyof BusEvents>(name: K, fn: (...args: BusEvents[K]) => void) { return this.on(name, fn as (...a: unknown[]) => void); }
}

export const bus = new Bus();
bus.setMaxListeners(50);
