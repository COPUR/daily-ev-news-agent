import type { NewsSourceDefinition } from "./catalog.js";

export interface NewsSourceCatalogRepository {
  upsertCatalogSource(source: NewsSourceDefinition, options: { preserveEnabled: boolean }): Promise<"created" | "updated">;
  disableDummySources(): Promise<number>;
}

export async function syncNewsSourceCatalog(args: {
  catalog: readonly NewsSourceDefinition[];
  repository: NewsSourceCatalogRepository;
  preserveEnabled?: boolean;
  disableDummySources?: boolean;
}) {
  let created = 0;
  let updated = 0;
  for (const source of args.catalog) {
    const result = await args.repository.upsertCatalogSource(source, {
      preserveEnabled: args.preserveEnabled !== false,
    });
    if (result === "created") created += 1;
    else updated += 1;
  }
  const disabledDummySources = args.disableDummySources
    ? await args.repository.disableDummySources()
    : 0;
  return { total: args.catalog.length, created, updated, disabledDummySources };
}
