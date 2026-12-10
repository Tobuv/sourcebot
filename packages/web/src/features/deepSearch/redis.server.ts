import 'server-only';
import { buildRedisTlsOptions, env } from "@sourcebot/shared";
import { Redis } from "ioredis";

let sharedClient: Redis | undefined;

/**
 * Creates a new Redis connection. Use a dedicated connection for blocking
 * operations and pub/sub subscribers.
 */
export const createRedisConnection = () => new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    ...buildRedisTlsOptions(),
});

/**
 * Returns a shared Redis connection for regular commands and publishing.
 */
export const getRedis = () => {
    if (!sharedClient) {
        sharedClient = createRedisConnection();
    }
    return sharedClient;
};
