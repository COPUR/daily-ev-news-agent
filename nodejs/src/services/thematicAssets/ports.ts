import type { ThematicAssetCandidate, ThematicAssetManifest } from "./types.js";

export interface AssetSourceAdapter {
  readonly name: string;
  search(query: string, limit: number): Promise<ThematicAssetCandidate[]>;
  download(candidate: ThematicAssetCandidate): Promise<Buffer>;
}

export interface PutAssetObjectInput {
  key: string;
  body: Buffer;
  contentType: string;
  metadata: Record<string, string>;
}

export interface PutAssetObjectResult {
  key: string;
  etag?: string;
  versionId?: string;
}

export interface ThematicAssetObjectStore {
  putAssetObject(input: PutAssetObjectInput): Promise<PutAssetObjectResult>;
  putManifest(manifest: ThematicAssetManifest): Promise<void>;
  getManifest(): Promise<ThematicAssetManifest | null>;
}
