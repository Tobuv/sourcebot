import 'server-only';
import { env } from "@sourcebot/shared";
import { mkdir, readFile, rm, writeFile } from "fs/promises";
import path from "path";

/**
 * Where artifact contents are stored. Kept behind an interface so that it can
 * be replaced by object storage (e.g. S3) later.
 */
export interface ArtifactStorage {
    put(key: string, data: Buffer): Promise<void>;
    get(key: string): Promise<Buffer>;
    delete(key: string): Promise<void>;
}

const KEY_PATTERN = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/;

export const assertValidStorageKey = (key: string) => {
    if (!KEY_PATTERN.test(key)) {
        throw new Error(`Invalid artifact storage key "${key}"`);
    }
};

export class LocalArtifactStorage implements ArtifactStorage {
    constructor(private readonly baseDir: string) { }

    private resolve(key: string) {
        assertValidStorageKey(key);
        return path.join(this.baseDir, ...key.split('/'));
    }

    async put(key: string, data: Buffer) {
        const file = this.resolve(key);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, data);
    }

    async get(key: string) {
        return readFile(this.resolve(key));
    }

    async delete(key: string) {
        await rm(this.resolve(key), { force: true });
    }
}

let storage: ArtifactStorage | undefined;

export const getArtifactStorage = (): ArtifactStorage => {
    storage ??= new LocalArtifactStorage(path.join(env.DATA_CACHE_DIR, 'deepsearch', 'artifacts'));
    return storage;
};
