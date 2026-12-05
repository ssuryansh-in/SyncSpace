import { serve } from "@hono/node-server";
import { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Hono } from "hono";
import { createApp } from "./app.js";
import { loadEnv, type EnvConfig } from "./config/env.js";
import { closeDb, getDb } from "./db/index.js";
import { PostgresListenerService } from "./services/listener.js";
import { MembershipConsumerService } from "./services/membership-consumer.js";
import { DeliveryEngine } from "./services/delivery.js";
import { WebSocketGateway } from "./realtime/index.js";
import { getAuth } from "./auth/index.js";

export interface StartServerOptions {
  config?: Partial<EnvConfig>;
  shutdownTimeoutMs?: number;
  registerSignalHandlers?: boolean;
  app?: Hono;
  listener?: PostgresListenerService | null;
  membershipConsumer?: MembershipConsumerService | null;
  deliveryEngine?: DeliveryEngine | null;
  gateway?: WebSocketGateway | null;
}

export interface ServerHandle {
  host: string;
  port: number;
  stop: () => Promise<void>;
  listener?: PostgresListenerService;
  membershipConsumer?: MembershipConsumerService;
  deliveryEngine?: DeliveryEngine;
  gateway?: WebSocketGateway;
}

/**
 * Starts the Hono application using @hono/node-server in a persistent Node.js process.
 *
 * @param options Configuration overrides, optional custom app, and lifecycle options
 * @returns ServerHandle containing the bound address and an idempotent stop function
 */
export async function startServer(
  options: StartServerOptions = {}
): Promise<ServerHandle> {
  const env: EnvConfig = {
    ...loadEnv(),
    ...options.config,
  };

  let isShuttingDown = false;

  const app =
    options.app ??
    createApp({
      config: env,
      isShuttingDown: () => isShuttingDown,
    });
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 5000;
  const registerSignals = options.registerSignalHandlers ?? false;

  let listener: PostgresListenerService | null = null;
  if (options.listener !== null) {
    if (options.listener) {
      listener = options.listener;
    } else if (env.DATABASE_URL) {
      listener = new PostgresListenerService();
    }
  }

  let membershipConsumer: MembershipConsumerService | null = null;
  if (options.membershipConsumer !== null) {
    if (options.membershipConsumer) {
      membershipConsumer = options.membershipConsumer;
    } else if (listener && typeof listener.onMembershipChange === "function") {
      membershipConsumer = new MembershipConsumerService({
        db: getDb(),
        listener,
      });
    }
  }

  let deliveryEngine: DeliveryEngine | null = null;
  if (options.deliveryEngine !== null) {
    if (options.deliveryEngine) {
      deliveryEngine = options.deliveryEngine;
    } else if (listener && typeof listener.onProjectEvent === "function") {
      deliveryEngine = new DeliveryEngine({
        db: getDb(),
        listener,
        membershipConsumer: membershipConsumer ?? undefined,
        shutdownTimeoutMs,
      });
    }
  }

  let gateway: WebSocketGateway | null = null;
  if (options.gateway !== null) {
    if (options.gateway) {
      gateway = options.gateway;
    } else if (deliveryEngine) {
      gateway = new WebSocketGateway({
        auth: getAuth(),
        deliveryEngine,
        allowedOrigins: env.ALLOWED_ORIGINS,
        db: getDb(),
        limits: {
          shutdownTimeoutMs,
          maxConnections: env.WS_MAX_CONNECTIONS,
        },
      });
    }
  }

  // Await dedicated PostgreSQL listener startup before binding network port if configured
  if (listener) {
    try {
      await listener.start();
      if (membershipConsumer) {
        membershipConsumer.start();
      }
      if (deliveryEngine) {
        deliveryEngine.start();
      }
    } catch (err) {
      if (deliveryEngine) {
        await deliveryEngine.stop().catch(() => {});
      }
      if (membershipConsumer) {
        await membershipConsumer.stop().catch(() => {});
      }
      await listener.stop().catch(() => {});
      throw err;
    }
  }

  try {
    return await new Promise<ServerHandle>((resolve, reject) => {
      let isStarted = false;

      // Start network server using @hono/node-server
      let nodeServer: ReturnType<typeof serve>;
      try {
        nodeServer = serve({
          fetch: app.fetch,
          port: env.PORT,
          hostname: env.HOST,
        });
      } catch (err) {
        reject(err);
        return;
      }

      // Cleanup listeners and reject if startup encounters an error (e.g. EADDRINUSE)
      const onStartupError = async (err: Error) => {
        if (!isStarted) {
          nodeServer.off("listening", onListening);
          if (gateway) {
            await gateway.shutdown(shutdownTimeoutMs).catch(() => {});
          }
          if (deliveryEngine) {
            await deliveryEngine.stop().catch(() => {});
          }
          if (membershipConsumer) {
            await membershipConsumer.stop().catch(() => {});
          }
          if (listener) {
            await listener.stop().catch(() => {});
          }
          reject(err);
        }
      };

      if (gateway) {
        nodeServer.on("upgrade", (req, socket, head) => {
          gateway!.handleUpgrade(req, socket, head).catch((err) => {
            if (!socket.destroyed) {
              socket.destroy();
            }
          });
        });
      }

    const onListening = () => {
      isStarted = true;
      nodeServer.off("error", onStartupError);

      const address = nodeServer.address();
      let boundPort = env.PORT;
      let boundHost = env.HOST;

      if (address && typeof address === "object") {
        const addrInfo = address as AddressInfo;
        boundPort = addrInfo.port;
        boundHost = addrInfo.address;
      }

      let shutdownPromise: Promise<void> | null = null;

      // Bounded graceful shutdown sequence
      const stop = async (): Promise<void> => {
        if (isShuttingDown && shutdownPromise) {
          return shutdownPromise;
        }

        isShuttingDown = true;

        shutdownPromise = (async () => {
          // 1. Drain and close WebSocket gateway connections first
          if (gateway) {
            await gateway.shutdown(shutdownTimeoutMs);
          }

          // 2. Drain and close HTTP server connections
          await new Promise<void>((resolveShutdown, rejectShutdown) => {
            let forceCloseTimer: NodeJS.Timeout | null = null;

            // Stop accepting new connections
            nodeServer.close((closeErr) => {
              if (forceCloseTimer) {
                clearTimeout(forceCloseTimer);
              }
              if (closeErr) {
                rejectShutdown(closeErr);
              } else {
                resolveShutdown();
              }
            });

            // Close idle keep-alive connections immediately
            if (
              "closeIdleConnections" in nodeServer &&
              typeof (nodeServer as { closeIdleConnections?: () => void }).closeIdleConnections === "function"
            ) {
              (nodeServer as { closeIdleConnections: () => void }).closeIdleConnections();
            }

            // Force-close in-flight connections that exceed the shutdown timeout boundary
            forceCloseTimer = setTimeout(() => {
              if (
                "closeAllConnections" in nodeServer &&
                typeof (nodeServer as { closeAllConnections?: () => void }).closeAllConnections === "function"
              ) {
                (nodeServer as { closeAllConnections: () => void }).closeAllConnections();
              }
            }, shutdownTimeoutMs);

            // Allow event loop to exit naturally if all connections drain before timer
            if (typeof forceCloseTimer.unref === "function") {
              forceCloseTimer.unref();
            }
          });

          // 2. Stop delivery engine if running
          if (deliveryEngine) {
            await deliveryEngine.stop();
          }

          // 3. Stop membership consumer if running
          if (membershipConsumer) {
            await membershipConsumer.stop();
          }

          // 4. Unlisten from PostgreSQL notification channels
          if (listener) {
            await listener.stop();
          }

          // 5. Close database connection pool with bounded timeout (2s)
          await closeDb();

          // Remove signal handlers upon shutdown completion if they were registered
          if (registerSignals) {
            process.off("SIGINT", onSigint);
            process.off("SIGTERM", onSigterm);
          }
        })();

        return shutdownPromise;
      };

      const onSigint = async () => {
        try {
          await stop();
        } catch {
          process.exit(1);
        }
      };

      const onSigterm = async () => {
        try {
          await stop();
        } catch {
          process.exit(1);
        }
      };

      if (registerSignals) {
        process.on("SIGINT", onSigint);
        process.on("SIGTERM", onSigterm);
      }

      resolve({
        host: boundHost,
        port: boundPort,
        stop,
        ...(listener ? { listener } : {}),
        ...(membershipConsumer ? { membershipConsumer } : {}),
        ...(deliveryEngine ? { deliveryEngine } : {}),
        ...(gateway ? { gateway } : {}),
      });
    };

    nodeServer.once("error", onStartupError);
    nodeServer.once("listening", onListening);
  });
} catch (err) {
  if (gateway) {
    await gateway.shutdown(shutdownTimeoutMs).catch(() => {});
  }
  if (deliveryEngine) {
    await deliveryEngine.stop().catch(() => {});
  }
  if (membershipConsumer) {
    await membershipConsumer.stop().catch(() => {});
  }
  if (listener) {
    await listener.stop().catch(() => {});
  }
  throw err;
}
}

// Direct execution entry point
const isMain =
  process.argv[1] &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isMain) {
  const env = loadEnv();
  startServer({
    config: env,
    registerSignalHandlers: true,
  })
    .then((handle) => {
      console.log(
        `SyncSpace server running at http://${handle.host}:${handle.port} (${env.NODE_ENV})`
      );
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[Startup Error]", message);
      process.exit(1);
    });
}
