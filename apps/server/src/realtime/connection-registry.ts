import type { ConnectionContext } from "./types.js";

/**
 * Identity-safe active connection registry for WebSocketGateway.
 * Prevents duplicate registrations, guarantees race-safe removal via reference checking,
 * and enables safe snapshot iteration during graceful server shutdown.
 */
export class ConnectionRegistry {
  private readonly _connections = new Map<string, ConnectionContext>();

  /**
   * Registers a newly initialized connection.
   * Returns true if registered successfully, or false if already present.
   */
  public register(ctx: ConnectionContext): boolean {
    if (this._connections.has(ctx.id)) {
      return false;
    }
    this._connections.set(ctx.id, ctx);
    return true;
  }

  /**
   * Identity-safe unregistration.
   * If expectedContext is provided, ensures that stale callbacks from previous connection instances
   * sharing the same ID cannot delete a newly registered instance.
   */
  public unregister(id: string, expectedContext?: ConnectionContext): boolean {
    const existing = this._connections.get(id);
    if (!existing) {
      return false;
    }
    if (expectedContext && existing !== expectedContext) {
      // Stale teardown callback ignored
      return false;
    }
    this._connections.delete(id);
    return true;
  }

  public get(id: string): ConnectionContext | undefined {
    return this._connections.get(id);
  }

  public has(id: string): boolean {
    return this._connections.has(id);
  }

  public get size(): number {
    return this._connections.size;
  }

  /**
   * Returns a snapshot array of all active connections for safe iteration.
   */
  public getAll(): ConnectionContext[] {
    return Array.from(this._connections.values());
  }

  public clear(): void {
    this._connections.clear();
  }
}
