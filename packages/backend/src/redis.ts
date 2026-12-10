import { env, buildRedisTlsOptions } from "@sourcebot/shared";
import { Redis } from 'ioredis';

export const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    ...buildRedisTlsOptions(),
});
