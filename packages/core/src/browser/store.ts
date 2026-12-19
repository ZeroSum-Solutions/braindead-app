// BT-6, BT-13: object store port for run artifacts plus in-memory test implementation.
export interface BrowserArtifactStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ readonly bytes: Uint8Array; readonly contentType: string } | null>;
}
export interface MemoryArtifactStore extends BrowserArtifactStore { keys(): string[] }

export function createMemoryArtifactStore(): MemoryArtifactStore {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    put: async (key, bytes, contentType) => { objects.set(key, { bytes: new Uint8Array(bytes), contentType }); },
    get: async (key) => { const f = objects.get(key); return f ? { bytes: new Uint8Array(f.bytes), contentType: f.contentType } : null; },
    keys: () => [...objects.keys()],
  };
}
