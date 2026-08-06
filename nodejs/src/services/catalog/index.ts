import { CatalogBrokerDispatcher } from "./brokerDispatcher.js";
import { CatalogEventBrokerPublisher } from "./brokerPublisher.js";
import { CatalogMongooseAdapter, ensureCatalogDatabaseGuards } from "./mongooseAdapter.js";
import { createCatalogProjectionRuntime } from "./projectionAdapters.js";
import { CatalogProjectionDispatcher } from "./projectionDispatcher.js";
import { CatalogApplicationService } from "./service.js";

const persistence = new CatalogMongooseAdapter();
const projectionRuntime = createCatalogProjectionRuntime();
const service = new CatalogApplicationService(persistence, projectionRuntime.cache);
const projectionDispatcher = new CatalogProjectionDispatcher(persistence, projectionRuntime.projection);
const brokerDispatcher = new CatalogBrokerDispatcher(persistence, new CatalogEventBrokerPublisher());

export function catalogService() {
  return service;
}

export function startCatalogProjectionDispatcher() {
  return projectionDispatcher.start();
}

export function startCatalogBrokerDispatcher() {
  return brokerDispatcher.start();
}

export function ensureCatalogGuards() {
  return ensureCatalogDatabaseGuards();
}

export function stopCatalogProjectionDispatcher() {
  return projectionDispatcher.stop();
}

export function stopCatalogBrokerDispatcher() {
  return brokerDispatcher.stop();
}
