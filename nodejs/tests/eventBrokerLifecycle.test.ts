import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import {
  KafkaEventBrokerPublisher,
  RabbitMqEventBrokerPublisher,
} from "../src/services/eventing/broker.js";

const baselineKafkaBrokers = env.KAFKA_BROKERS_CSV;
const baselineRabbitMqUrl = env.RABBITMQ_URL;
const baselineRequestTimeoutSeconds = env.REQUEST_TIMEOUT_SECONDS;

afterEach(() => {
  vi.useRealTimers();
  env.KAFKA_BROKERS_CSV = baselineKafkaBrokers;
  env.RABBITMQ_URL = baselineRabbitMqUrl;
  env.REQUEST_TIMEOUT_SECONDS = baselineRequestTimeoutSeconds;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function rabbitConnection() {
  const channelEvents = new EventEmitter();
  const connectionEvents = new EventEmitter();
  const channel = {
    on: vi.fn((event: string, handler: (...args: any[]) => void) => channelEvents.on(event, handler)),
    once: vi.fn((event: string, handler: (...args: any[]) => void) => channelEvents.once(event, handler)),
    off: vi.fn((event: string, handler: (...args: any[]) => void) => channelEvents.off(event, handler)),
    assertExchange: vi.fn(async () => undefined),
    checkExchange: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    publish: vi.fn(() => true),
    waitForConfirms: vi.fn(async () => undefined),
  };
  const connection = {
    on: vi.fn((event: string, handler: (...args: any[]) => void) => connectionEvents.on(event, handler)),
    createConfirmChannel: vi.fn(async () => channel),
    close: vi.fn(async () => undefined),
  };
  return { connection, channel, channelEvents, connectionEvents };
}

const message = {
  topic: "news.created",
  key: "news-1",
  payload: { eventId: "event-1" },
};

describe("event broker publisher lifecycle", () => {
  it("coalesces concurrent Kafka connection attempts", async () => {
    env.KAFKA_BROKERS_CSV = "kafka.example.test:9092";
    const connection = deferred<void>();
    const producer = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(() => connection.promise),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
    };
    const producerFactory = vi.fn(() => producer);
    const Kafka = vi.fn(function Kafka() {
      return { producer: producerFactory };
    });
    const publisher = new KafkaEventBrokerPublisher(async () => ({ Kafka }));

    const first = publisher.connect();
    const second = publisher.connect();
    await vi.waitFor(() => expect(producer.connect).toHaveBeenCalledTimes(1));
    connection.resolve();
    await Promise.all([first, second]);

    expect(Kafka).toHaveBeenCalledTimes(1);
    expect(producerFactory).toHaveBeenCalledTimes(1);
    await publisher.close();
    expect(producer.disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not reactivate a Kafka producer that disconnects during setup", async () => {
    env.KAFKA_BROKERS_CSV = "kafka.example.test:9092";
    let disconnectHandler: (() => void) | undefined;
    const producer = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn((_event: string, handler: () => void) => { disconnectHandler = handler; }),
      connect: vi.fn(async () => { disconnectHandler?.(); }),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
    };
    const Kafka = vi.fn(function Kafka() {
      return { producer: () => producer };
    });
    const publisher = new KafkaEventBrokerPublisher(async () => ({ Kafka }));

    await expect(publisher.connect()).rejects.toThrow(/closed or was superseded during setup/i);
    expect(producer.disconnect).toHaveBeenCalledTimes(1);
    await publisher.close();
  });

  it("uses Kafka cluster metadata to detect stale cached connectivity and reconnect", async () => {
    env.KAFKA_BROKERS_CSV = "kafka.example.test:9092";
    const producer = () => ({
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
    });
    const admin = (describeCluster: () => Promise<unknown>) => ({
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      describeCluster: vi.fn(describeCluster),
    });
    const producers = [producer(), producer()];
    const admins = [
      admin(async () => { throw new Error("metadata unavailable"); }),
      admin(async () => ({ brokers: [{ nodeId: 1 }] })),
    ];
    let generation = 0;
    const Kafka = vi.fn(function Kafka() {
      const current = generation++;
      return {
        producer: () => producers[current],
        admin: () => admins[current],
      };
    });
    const publisher = new KafkaEventBrokerPublisher(async () => ({ Kafka }));

    await publisher.connect();
    await expect(publisher.checkReadiness()).rejects.toThrow("metadata unavailable");
    await expect(publisher.checkReadiness()).resolves.toBeUndefined();

    expect(Kafka).toHaveBeenCalledTimes(2);
    expect(admins[0].describeCluster).toHaveBeenCalledTimes(1);
    expect(admins[1].describeCluster).toHaveBeenCalledTimes(1);
    expect(admins[0].disconnect).toHaveBeenCalledTimes(1);
    expect(producers[0].disconnect).toHaveBeenCalledTimes(1);
    await publisher.close();
    expect(admins[1].disconnect).toHaveBeenCalledTimes(1);
    expect(producers[1].disconnect).toHaveBeenCalledTimes(1);
  });

  it("coalesces then evicts a stalled Kafka readiness probe so a replacement can recover", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.KAFKA_BROKERS_CSV = "kafka.example.test:9092";
    const metadata = deferred<{ brokers: Array<{ nodeId: number }> }>();
    const firstProducer = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
    };
    const secondProducer = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
    };
    const firstAdmin = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      describeCluster: vi.fn(() => metadata.promise),
    };
    const secondAdmin = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      describeCluster: vi.fn(async () => ({ brokers: [{ nodeId: 2 }] })),
    };
    const clients = [
      { producer: () => firstProducer, admin: () => firstAdmin },
      { producer: () => secondProducer, admin: () => secondAdmin },
    ];
    let clientIndex = 0;
    const Kafka = vi.fn(function Kafka() {
      return clients[clientIndex++];
    });
    const publisher = new KafkaEventBrokerPublisher(async () => ({ Kafka }));
    await publisher.connect();

    const first = publisher.checkReadiness();
    const second = publisher.checkReadiness();
    await vi.advanceTimersByTimeAsync(0);
    expect(firstAdmin.describeCluster).toHaveBeenCalledTimes(1);
    const firstRejected = expect(first).rejects.toThrow(/Kafka readiness probe deadline exceeded/i);
    const secondRejected = expect(second).rejects.toThrow(/Kafka readiness probe deadline exceeded/i);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([firstRejected, secondRejected]);

    await expect(publisher.checkReadiness()).resolves.toBeUndefined();
    expect(firstAdmin.describeCluster).toHaveBeenCalledTimes(1);
    expect(secondAdmin.describeCluster).toHaveBeenCalledTimes(1);
    expect(Kafka).toHaveBeenCalledTimes(2);
    await publisher.close();
  });

  it("closes a RabbitMQ connection that completes during shutdown and can reconnect cleanly", async () => {
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const firstConnect = deferred<any>();
    const first = rabbitConnection();
    const second = rabbitConnection();
    const connect = vi.fn()
      .mockImplementationOnce(() => firstConnect.promise)
      .mockResolvedValueOnce(second.connection);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({ connect }));

    const connecting = publisher.connect().then(
      () => null,
      (error) => error as Error,
    );
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    const closing = publisher.close();
    firstConnect.resolve(first.connection);
    const connectionError = await connecting;
    await closing;

    expect(connectionError).toBeInstanceOf(Error);
    expect(first.connection.createConfirmChannel).not.toHaveBeenCalled();
    expect(first.channel.close).not.toHaveBeenCalled();
    expect(first.connection.close).toHaveBeenCalledTimes(1);

    await publisher.connect();
    expect(connect).toHaveBeenCalledTimes(2);
    await publisher.close();
    expect(second.channel.close).toHaveBeenCalledTimes(1);
    expect(second.connection.close).toHaveBeenCalledTimes(1);
  });

  it("closes the RabbitMQ socket when confirm-channel setup fails", async () => {
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const failed = rabbitConnection();
    failed.connection.createConfirmChannel.mockRejectedValueOnce(new Error("channel setup failed"));
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({
      connect: vi.fn(async () => failed.connection),
    }));

    await expect(publisher.connect()).rejects.toThrow("channel setup failed");
    expect(failed.connection.close).toHaveBeenCalledTimes(1);
    await publisher.close();
    expect(failed.connection.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      stage: "confirm-channel creation",
      stall(rabbit: ReturnType<typeof rabbitConnection>, pending: Promise<unknown>) {
        rabbit.connection.createConfirmChannel.mockImplementationOnce(() => pending);
      },
      expectedError: /confirm-channel setup deadline exceeded/i,
    },
    {
      stage: "exchange assertion",
      stall(rabbit: ReturnType<typeof rabbitConnection>, pending: Promise<unknown>) {
        rabbit.channel.assertExchange.mockImplementationOnce(() => pending);
      },
      expectedError: /exchange setup deadline exceeded/i,
    },
  ])("bounds stalled RabbitMQ $stage and releases its connection", async ({ stall, expectedError }) => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const rabbit = rabbitConnection();
    const pending = deferred<unknown>();
    stall(rabbit, pending.promise);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({
      connect: vi.fn(async () => rabbit.connection),
    }));

    const connecting = publisher.connect();
    const rejected = expect(connecting).rejects.toThrow(expectedError);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;

    expect(rabbit.connection.close).toHaveBeenCalled();
    await publisher.close();
  });

  it("reconnects after a timed-out RabbitMQ confirm-channel setup without waiting for the raw setup", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const first = rabbitConnection();
    const second = rabbitConnection();
    first.connection.createConfirmChannel.mockImplementationOnce(() => new Promise(() => undefined));
    const connect = vi.fn()
      .mockResolvedValueOnce(first.connection)
      .mockResolvedValueOnce(second.connection);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({ connect }));

    const firstConnect = publisher.connect();
    const rejected = expect(firstConnect).rejects.toThrow(/confirm-channel setup deadline exceeded/i);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    await publisher.connect();

    expect(connect).toHaveBeenCalledTimes(2);
    await publisher.close();
  });

  it("bounds RabbitMQ shutdown even when transport close never settles", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const rabbit = rabbitConnection();
    rabbit.channel.close.mockImplementation(() => new Promise<void>(() => undefined));
    rabbit.connection.close.mockImplementation(() => new Promise<void>(() => undefined));
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({
      connect: vi.fn(async () => rabbit.connection),
    }));
    await publisher.connect();

    const closing = publisher.close();
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(closing).resolves.toBeUndefined();
  });

  it("uses a RabbitMQ exchange round trip to detect stale cached connectivity and reconnect", async () => {
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const first = rabbitConnection();
    const second = rabbitConnection();
    first.channel.checkExchange.mockRejectedValueOnce(new Error("socket unavailable"));
    const connect = vi.fn()
      .mockResolvedValueOnce(first.connection)
      .mockResolvedValueOnce(second.connection);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({ connect }));

    await publisher.connect();
    await expect(publisher.checkReadiness()).rejects.toThrow("socket unavailable");
    await expect(publisher.checkReadiness()).resolves.toBeUndefined();

    expect(connect).toHaveBeenCalledTimes(2);
    expect(first.channel.checkExchange).toHaveBeenCalledTimes(1);
    expect(second.channel.checkExchange).toHaveBeenCalledTimes(1);
    expect(first.channel.close).toHaveBeenCalledTimes(1);
    expect(first.connection.close).toHaveBeenCalledTimes(1);
    await publisher.close();
  });

  it("coalesces then evicts a stalled RabbitMQ readiness probe so a replacement can recover", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const firstRabbit = rabbitConnection();
    const secondRabbit = rabbitConnection();
    const exchangeCheck = deferred<void>();
    firstRabbit.channel.checkExchange.mockImplementation(() => exchangeCheck.promise);
    const connect = vi.fn()
      .mockResolvedValueOnce(firstRabbit.connection)
      .mockResolvedValueOnce(secondRabbit.connection);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({ connect }));
    await publisher.connect();

    const first = publisher.checkReadiness();
    const second = publisher.checkReadiness();
    await vi.advanceTimersByTimeAsync(0);
    expect(firstRabbit.channel.checkExchange).toHaveBeenCalledTimes(1);
    const firstRejected = expect(first).rejects.toThrow(/RabbitMQ readiness probe deadline exceeded/i);
    const secondRejected = expect(second).rejects.toThrow(/RabbitMQ readiness probe deadline exceeded/i);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all([firstRejected, secondRejected]);

    await expect(publisher.checkReadiness()).resolves.toBeUndefined();
    expect(firstRabbit.channel.checkExchange).toHaveBeenCalledTimes(1);
    expect(secondRabbit.channel.checkExchange).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(2);
    await publisher.close();
  });

  it("does not let a stale RabbitMQ readiness timeout close a replacement connection", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const first = rabbitConnection();
    const second = rabbitConnection();
    const exchangeCheck = deferred<void>();
    first.channel.checkExchange.mockImplementation(() => exchangeCheck.promise);
    const connect = vi.fn()
      .mockResolvedValueOnce(first.connection)
      .mockResolvedValueOnce(second.connection);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({ connect }));
    await publisher.connect();

    const readiness = publisher.checkReadiness();
    const readinessRejected = expect(readiness).rejects.toThrow(/readiness probe deadline exceeded/i);
    await vi.advanceTimersByTimeAsync(0);
    first.channelEvents.emit("close");
    await publisher.publish(message);
    expect(connect).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    await readinessRejected;
    expect(second.channel.close).not.toHaveBeenCalled();
    expect(second.connection.close).not.toHaveBeenCalled();

    exchangeCheck.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await publisher.publish(message);
    expect(connect).toHaveBeenCalledTimes(2);
    await publisher.close();
  });

  it("does not let a stale Kafka readiness timeout deactivate a replacement producer", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.KAFKA_BROKERS_CSV = "kafka.example.test:9092";
    const metadata = deferred<{ brokers: Array<{ nodeId: number }> }>();
    let disconnectFirstProducer: (() => void) | undefined;
    const firstProducer = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn((_event: string, handler: () => void) => { disconnectFirstProducer = handler; }),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
    };
    const secondProducer = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
    };
    const firstAdmin = {
      events: { DISCONNECT: "disconnect" },
      on: vi.fn(),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      describeCluster: vi.fn(() => metadata.promise),
    };
    const clients = [
      { producer: () => firstProducer, admin: () => firstAdmin },
      { producer: () => secondProducer, admin: vi.fn() },
    ];
    let clientIndex = 0;
    const Kafka = vi.fn(function Kafka() { return clients[clientIndex++]; });
    const publisher = new KafkaEventBrokerPublisher(async () => ({ Kafka }));
    await publisher.connect();

    const readiness = publisher.checkReadiness();
    const readinessRejected = expect(readiness).rejects.toThrow(/readiness probe deadline exceeded/i);
    await vi.advanceTimersByTimeAsync(0);
    disconnectFirstProducer?.();
    await publisher.publish(message);
    expect(Kafka).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    await readinessRejected;
    metadata.resolve({ brokers: [{ nodeId: 1 }] });
    await vi.advanceTimersByTimeAsync(0);
    await publisher.publish(message);

    expect(Kafka).toHaveBeenCalledTimes(2);
    expect(secondProducer.disconnect).not.toHaveBeenCalled();
    await publisher.close();
  });

  it("rejects publisher backpressure when the RabbitMQ channel closes and removes transient listeners", async () => {
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const rabbit = rabbitConnection();
    rabbit.channel.publish.mockReturnValue(false);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({
      connect: vi.fn(async () => rabbit.connection),
    }));
    await publisher.connect();
    const baselineListeners = {
      drain: rabbit.channelEvents.listenerCount("drain"),
      error: rabbit.channelEvents.listenerCount("error"),
      close: rabbit.channelEvents.listenerCount("close"),
    };

    const publishing = publisher.publish(message);
    await vi.waitFor(() => expect(rabbit.channel.publish).toHaveBeenCalledTimes(1));
    rabbit.channelEvents.emit("close");

    await expect(publishing).rejects.toThrow(/closed while waiting for publisher backpressure/i);
    expect(rabbit.channel.waitForConfirms).not.toHaveBeenCalled();
    expect(rabbit.channelEvents.listenerCount("drain")).toBe(baselineListeners.drain);
    expect(rabbit.channelEvents.listenerCount("error")).toBe(baselineListeners.error);
    expect(rabbit.channelEvents.listenerCount("close")).toBe(baselineListeners.close);
    await publisher.close();
  });

  it("bounds RabbitMQ publisher backpressure when neither drain nor failure arrives", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const rabbit = rabbitConnection();
    rabbit.channel.publish.mockReturnValue(false);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({
      connect: vi.fn(async () => rabbit.connection),
    }));
    await publisher.connect();

    const publishing = publisher.publish(message);
    const rejected = expect(publishing).rejects.toThrow(/backpressure deadline exceeded/i);
    await vi.advanceTimersByTimeAsync(1_000);

    await rejected;
    expect(rabbit.channel.waitForConfirms).not.toHaveBeenCalled();
    expect(rabbit.channelEvents.listenerCount("drain")).toBe(0);
    await publisher.close();
  });

  it("bounds a stalled RabbitMQ publisher confirmation and retires the exact channel", async () => {
    vi.useFakeTimers();
    env.REQUEST_TIMEOUT_SECONDS = 1;
    env.RABBITMQ_URL = "amqp://outbox:secret@rabbitmq.example.test:5672/daily-ev";
    const first = rabbitConnection();
    const second = rabbitConnection();
    first.channel.waitForConfirms.mockImplementation(() => new Promise<void>(() => undefined));
    const connect = vi.fn()
      .mockResolvedValueOnce(first.connection)
      .mockResolvedValueOnce(second.connection);
    const publisher = new RabbitMqEventBrokerPublisher(async () => ({ connect }));
    await publisher.connect();

    const publishing = publisher.publish(message);
    const rejected = expect(publishing).rejects.toThrow(/publisher confirm deadline exceeded/i);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    await vi.advanceTimersByTimeAsync(0);

    expect(first.channel.close).toHaveBeenCalled();
    expect(first.connection.close).toHaveBeenCalled();
    await publisher.publish(message);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(second.channel.waitForConfirms).toHaveBeenCalledTimes(1);
    await publisher.close();
  });
});
