import type { ConnectOptions } from "mongoose";

export type ParsedMongoConnectionUri = {
  valid: boolean;
  scheme: "mongodb" | "mongodb+srv" | null;
  hosts: string[];
  hasCredentials: boolean;
  tlsEnabled: boolean;
  tlsInsecure: boolean;
  replicaSet: string | null;
  directConnection: boolean;
  retryWrites: boolean | null;
  writeConcernW: string | number | null;
  journal: boolean | null;
  readPreference: string | null;
};

export type HaUriValidationOptions = {
  requireAuth?: boolean;
  requireTls?: boolean;
  minSeedHosts?: number;
};

export type HaUriValidationResult = {
  valid: boolean;
  errors: string[];
  summary: Omit<ParsedMongoConnectionUri, "valid" | "hasCredentials" | "tlsInsecure">;
};

export type ReplicaSetMemberAssessment = {
  id: number;
  host: string;
  stateStr: string;
  health: number;
  voting: boolean;
  arbiterOnly: boolean;
  lagSeconds: number | null;
};

export type ReplicaSetQuorumAssessment = {
  ok: boolean;
  errors: string[];
  setName: string | null;
  votingMembersCount: number;
  healthyVotingMembersCount: number;
  dataBearingHealthyCount: number;
  quorumThreshold: number;
  hasQuorum: boolean;
  hasWritablePrimary: boolean;
  majorityWriteCapable: boolean;
  primaryHost: string | null;
  maxReplicationLagSeconds: number;
  members: ReplicaSetMemberAssessment[];
};

const HEALTHY_VOTING_STATES = new Set(["PRIMARY", "SECONDARY", "ARBITER"]);
const HEALTHY_DATA_STATES = new Set(["PRIMARY", "SECONDARY"]);

function hasPlaceholder(value: string): boolean {
  return /(?:^|[^a-z])replace_(?:me|with)(?:_|$)/i.test(String(value || ""));
}

function parseBooleanQueryParam(value: string | null): boolean | null {
  if (value === null) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return null;
}

function parseQueryParams(rawQuery: string): URLSearchParams {
  return new URLSearchParams(rawQuery);
}

function dateMillis(value: unknown): number | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function parseMongoConnectionUri(rawUri: string): ParsedMongoConnectionUri {
  const empty: ParsedMongoConnectionUri = {
    valid: false,
    scheme: null,
    hosts: [],
    hasCredentials: false,
    tlsEnabled: false,
    tlsInsecure: false,
    replicaSet: null,
    directConnection: false,
    retryWrites: null,
    writeConcernW: null,
    journal: null,
    readPreference: null,
  };

  const trimmed = String(rawUri || "").trim();
  const match = trimmed.match(/^(mongodb(?:\+srv)?):\/\/([^/?#]+)(?:\/([^?#]*))?(?:\?([^#]*))?$/i);
  if (!match) return empty;

  const scheme = match[1].toLowerCase() as "mongodb" | "mongodb+srv";
  const authority = match[2];
  const rawQuery = match[4] || "";
  const atIndex = authority.lastIndexOf("@");
  const credentials = atIndex >= 0 ? authority.slice(0, atIndex) : "";
  const hostSection = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
  const hosts = hostSection
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean);

  if (hosts.length === 0) return empty;
  if (scheme === "mongodb+srv" && hosts.length !== 1) return empty;

  let hasCredentials = false;
  if (credentials) {
    const colonIndex = credentials.indexOf(":");
    hasCredentials = colonIndex > 0 && colonIndex < credentials.length - 1;
  }

  const params = parseQueryParams(rawQuery);
  const tlsParam = parseBooleanQueryParam(params.get("tls"));
  const sslParam = parseBooleanQueryParam(params.get("ssl"));
  const tlsEnabled = scheme === "mongodb+srv"
    ? tlsParam !== false && sslParam !== false
    : tlsParam === true || sslParam === true;

  const tlsInsecure = parseBooleanQueryParam(params.get("tlsInsecure")) === true
    || parseBooleanQueryParam(params.get("tlsAllowInvalidCertificates")) === true
    || parseBooleanQueryParam(params.get("sslValidate")) === false;

  const authMechanism = (params.get("authMechanism") || "").trim().toUpperCase();
  if (authMechanism === "MONGODB-X509" || authMechanism === "MONGODB-AWS") {
    hasCredentials = true;
  }

  const replicaSetRaw = (params.get("replicaSet") || "").trim();
  const directConnection = parseBooleanQueryParam(params.get("directConnection")) === true;
  const retryWrites = parseBooleanQueryParam(params.get("retryWrites"));
  const rawW = params.get("w");
  let writeConcernW: string | number | null = null;
  if (rawW !== null && rawW.trim() !== "") {
    const numericW = Number(rawW);
    writeConcernW = Number.isInteger(numericW) && String(numericW) === rawW.trim() ? numericW : rawW.trim();
  }
  const journal = parseBooleanQueryParam(params.get("journal")) ?? parseBooleanQueryParam(params.get("j"));
  const readPreference = (params.get("readPreference") || "").trim() || null;

  return {
    valid: true,
    scheme,
    hosts,
    hasCredentials,
    tlsEnabled,
    tlsInsecure,
    replicaSet: replicaSetRaw || null,
    directConnection,
    retryWrites,
    writeConcernW,
    journal,
    readPreference,
  };
}

export function validateHaMongoUri(
  uri: string,
  options: HaUriValidationOptions = {},
): HaUriValidationResult {
  const requireAuth = options.requireAuth ?? false;
  const requireTls = options.requireTls ?? false;
  const minSeedHosts = Math.max(1, options.minSeedHosts ?? 3);
  const parsed = parseMongoConnectionUri(uri);
  const errors: string[] = [];

  if (!parsed.valid) {
    errors.push("MONGODB_URI must be a valid mongodb:// or mongodb+srv:// URI");
  }
  if (hasPlaceholder(uri)) {
    errors.push("MONGODB_URI must not contain placeholder values");
  }
  if (requireAuth && !parsed.hasCredentials) {
    errors.push("MONGODB_URI must include a database identity");
  }
  if (requireTls && !parsed.tlsEnabled) {
    errors.push("MONGODB_URI must require TLS");
  }
  if (parsed.tlsInsecure) {
    errors.push("MONGODB_URI must not disable TLS certificate verification");
  }
  if (parsed.directConnection) {
    errors.push("MONGODB_URI must not enable directConnection=true in HA mode");
  }
  if (parsed.valid && parsed.scheme === "mongodb") {
    if (!parsed.replicaSet) {
      errors.push("MONGODB_URI must specify replicaSet for non-SRV replica set discovery");
    }
    if (parsed.hosts.length < minSeedHosts) {
      errors.push(`MONGODB_URI must list at least ${minSeedHosts} seed hosts for non-SRV replica set discovery`);
    }
  }
  if (parsed.writeConcernW !== null) {
    const isMajority = parsed.writeConcernW === "majority";
    const isNumericQuorum = typeof parsed.writeConcernW === "number" && parsed.writeConcernW >= 2;
    if (!isMajority && !isNumericQuorum) {
      errors.push("MONGODB_URI must not weaken write concern below majority");
    }
  }
  if (parsed.journal === false) {
    errors.push("MONGODB_URI must not disable journaled writes");
  }
  if (parsed.retryWrites === false) {
    errors.push("MONGODB_URI must not disable retryWrites");
  }

  return {
    valid: errors.length === 0,
    errors,
    summary: {
      scheme: parsed.scheme,
      hosts: parsed.hosts,
      tlsEnabled: parsed.tlsEnabled,
      replicaSet: parsed.replicaSet,
      directConnection: parsed.directConnection,
      retryWrites: parsed.retryWrites,
      writeConcernW: parsed.writeConcernW,
      journal: parsed.journal,
      readPreference: parsed.readPreference,
    },
  };
}

export function buildMongoConnectOptions(input: {
  maxPoolSize: number;
  minPoolSize: number;
  serverSelectionTimeoutMS: number;
  socketTimeoutMS: number;
  maxIdleTimeMS: number;
  autoIndex: boolean;
}): ConnectOptions {
  return {
    maxPoolSize: input.maxPoolSize,
    minPoolSize: input.minPoolSize,
    serverSelectionTimeoutMS: input.serverSelectionTimeoutMS,
    socketTimeoutMS: input.socketTimeoutMS,
    maxIdleTimeMS: input.maxIdleTimeMS,
    autoIndex: input.autoIndex,
    monitorCommands: true,
    retryWrites: true,
    retryReads: true,
    writeConcern: { w: "majority", j: true },
    family: 4,
  };
}

export function assessReplicaSetQuorum(
  replStatus: Record<string, unknown>,
  options: {
    replConfig?: Record<string, unknown>;
    expectedMinVotingMembers?: number;
    maxAllowedLagSeconds?: number;
  } = {},
): ReplicaSetQuorumAssessment {
  const expectedMinVotingMembers = Math.max(1, options.expectedMinVotingMembers ?? 3);
  const maxAllowedLagSeconds = Math.max(1, options.maxAllowedLagSeconds ?? 30);
  const rawMembers = Array.isArray(replStatus?.members) ? (replStatus.members as Array<Record<string, unknown>>) : [];
  const rawConfigMembers = Array.isArray(options.replConfig?.members)
    ? (options.replConfig.members as Array<Record<string, unknown>>)
    : [];
  const configById = new Map<number, Record<string, unknown>>();
  for (const cfg of rawConfigMembers) {
    const id = Number(cfg?._id);
    if (Number.isInteger(id)) configById.set(id, cfg);
  }

  const primaryRaw = rawMembers.find((member) => String(member?.stateStr || "").toUpperCase() === "PRIMARY");
  const primaryOptimeMs = dateMillis(primaryRaw?.optimeDate);

  const members: ReplicaSetMemberAssessment[] = rawMembers.map((member, idx) => {
    const id = Number.isInteger(Number(member?._id)) ? Number(member._id) : idx;
    const cfg = configById.get(id);
    const stateStr = String(member?.stateStr || "UNKNOWN").toUpperCase();
    const health = Number(member?.health ?? 0);
    const hidden = Boolean(cfg?.hidden);
    const votes = cfg && cfg.votes !== undefined ? Number(cfg.votes) : hidden ? 0 : 1;
    const voting = votes > 0;
    const arbiterOnly = Boolean(cfg?.arbiterOnly) || stateStr === "ARBITER";
    const memberOptimeMs = dateMillis(member?.optimeDate);
    const lagSeconds =
      stateStr === "SECONDARY" && primaryOptimeMs !== null && memberOptimeMs !== null
        ? Math.max(0, (primaryOptimeMs - memberOptimeMs) / 1000)
        : stateStr === "PRIMARY"
          ? 0
          : null;
    return {
      id,
      host: String(member?.name || cfg?.host || `member-${id}`),
      stateStr,
      health,
      voting,
      arbiterOnly,
      lagSeconds,
    };
  });

  const votingMembers = members.filter((member) => member.voting);
  const healthyVotingMembers = votingMembers.filter(
    (member) => member.health === 1 && HEALTHY_VOTING_STATES.has(member.stateStr),
  );
  const healthyDataBearingVotingMembers = votingMembers.filter(
    (member) => !member.arbiterOnly && member.health === 1 && HEALTHY_DATA_STATES.has(member.stateStr),
  );
  const votingMembersCount = votingMembers.length;
  const healthyVotingMembersCount = healthyVotingMembers.length;
  const dataBearingHealthyCount = healthyDataBearingVotingMembers.length;
  const quorumThreshold = votingMembersCount > 0 ? Math.floor(votingMembersCount / 2) + 1 : 1;
  const primary = healthyVotingMembers.find((member) => member.stateStr === "PRIMARY") || null;
  const hasQuorum = votingMembersCount >= expectedMinVotingMembers && healthyVotingMembersCount >= quorumThreshold;
  const hasWritablePrimary = Boolean(primary) && healthyVotingMembersCount >= quorumThreshold;
  const majorityWriteCapable = Boolean(primary) && dataBearingHealthyCount >= quorumThreshold;
  const lagValues = members
    .filter((member) => member.stateStr === "SECONDARY" && member.health === 1 && member.lagSeconds !== null)
    .map((member) => member.lagSeconds as number);
  const maxReplicationLagSeconds = lagValues.length > 0 ? Math.max(...lagValues) : 0;

  const errors: string[] = [];
  if (votingMembersCount < expectedMinVotingMembers) {
    errors.push(`Replica set requires at least ${expectedMinVotingMembers} voting members (found ${votingMembersCount})`);
  }
  if (healthyVotingMembersCount < quorumThreshold) {
    errors.push(`Replica set lacks election quorum (${healthyVotingMembersCount}/${quorumThreshold} healthy voting members)`);
  }
  if (!primary) {
    errors.push("Replica set has no healthy writable PRIMARY");
  }
  if (!majorityWriteCapable) {
    errors.push("Replica set lacks a majority of healthy data-bearing voting members for w:majority");
  }
  if (maxReplicationLagSeconds > maxAllowedLagSeconds) {
    errors.push(`Replica set secondary lag ${maxReplicationLagSeconds.toFixed(1)}s exceeds threshold ${maxAllowedLagSeconds}s`);
  }

  return {
    ok: errors.length === 0,
    errors,
    setName: typeof replStatus?.set === "string" ? replStatus.set : null,
    votingMembersCount,
    healthyVotingMembersCount,
    dataBearingHealthyCount,
    quorumThreshold,
    hasQuorum,
    hasWritablePrimary,
    majorityWriteCapable,
    primaryHost: primary?.host || null,
    maxReplicationLagSeconds,
    members,
  };
}

export function assertHaReplicaSetConnection(
  hello: Record<string, unknown>,
  replStatus?: Record<string, unknown>,
  replConfig?: Record<string, unknown>,
  options: {
    requireHa?: boolean;
    expectedMinVotingMembers?: number;
    maxAllowedLagSeconds?: number;
  } = {},
): ReplicaSetQuorumAssessment | null {
  if (hello?.msg === "isdbgrid") return null;
  if (!options.requireHa) return null;
  if (!replStatus) {
    throw new Error("HA MongoDB mode requires replica set status inspection.");
  }
  const assessment = assessReplicaSetQuorum(replStatus, {
    replConfig,
    expectedMinVotingMembers: options.expectedMinVotingMembers ?? 3,
    maxAllowedLagSeconds: options.maxAllowedLagSeconds ?? 30,
  });
  if (!assessment.ok) {
    throw new Error(`HA MongoDB replica set check failed: ${assessment.errors.join("; ")}`);
  }
  return assessment;
}
