"use strict";

const path = require("node:path");

function loadCrowkisGrpc(options = {}) {
  let grpc;
  let protoLoader;
  try {
    grpc = require("@grpc/grpc-js");
    protoLoader = require("@grpc/proto-loader");
  } catch (error) {
    throw new Error("Crowkis gRPC support requires npm packages @grpc/grpc-js and @grpc/proto-loader");
  }

  const protoPath = options.protoPath || path.join(__dirname, "crowkis.proto");
  const definition = protoLoader.loadSync(protoPath, {
    defaults: true,
    enums: String,
    keepCase: false,
    longs: Number,
    oneofs: true,
  });
  return grpc.loadPackageDefinition(definition).crowkis.v1;
}

class CrowkisGrpcClient {
  constructor(options = {}) {
    const target = options.target || "127.0.0.1:6385";
    const api = loadCrowkisGrpc(options);
    let credentials;
    if (options.credentials) {
      credentials = options.credentials;
    } else {
      const grpc = require("@grpc/grpc-js");
      credentials = grpc.credentials.createInsecure();
    }
    this.client = new api.CrowkisCache(target, credentials);
    // Not enumerable: logging or JSON.stringify of a client must not print it.
    Object.defineProperty(this, "authToken", { value: options.authToken, enumerable: false, writable: true });
    this.timeoutMs = options.timeoutMs || 5000;
  }

  metadata() {
    if (!this.authToken) return undefined;
    const grpc = require("@grpc/grpc-js");
    const metadata = new grpc.Metadata();
    metadata.set("x-crowkis-auth-token", this.authToken);
    return metadata;
  }

  get(query, options = {}) {
    return unary(this.client, "Get", request(query, options), this.metadata(), this.timeoutMs);
  }

  set(query, response, options = {}) {
    return unary(
      this.client,
      "Set",
      {
        query: toBuffer(query),
        response: toBuffer(response),
        ttlSecs: Number(options.ttlSecs || options.ttl || 0),
        tenant: options.tenant || "",
        model: options.model || "",
        image: options.image ? toBuffer(options.image) : Buffer.alloc(0),
      },
      this.metadata(),
      this.timeoutMs,
    );
  }

  getStream(query, options = {}) {
    return this.client.GetStream(request(query, options), this.metadata());
  }

  stats() {
    return unary(this.client, "Stats", {}, this.metadata(), this.timeoutMs);
  }

  invalidate(options = {}) {
    return unary(this.client, "Invalidate", { tenant: options.tenant || "" }, this.metadata(), this.timeoutMs);
  }

  close() {
    this.client.close();
  }
}

function unary(client, method, payload, metadata, timeoutMs) {
  return new Promise((resolve, reject) => {
    const callback = (error, response) => (error ? reject(error) : resolve(response));
    const options = { deadline: new Date(Date.now() + timeoutMs) };
    if (metadata) client[method](payload, metadata, options, callback);
    else client[method](payload, options, callback);
  });
}

function request(query, options = {}) {
  const payload = {
    query: toBuffer(query),
    tenant: options.tenant || "",
    model: options.model || "",
    format: options.format || "",
  };
  if (options.threshold !== undefined) payload.threshold = Number(options.threshold);
  if (options.chunkTokens !== undefined || options.chunk_tokens !== undefined) {
    payload.chunkTokens = Number(options.chunkTokens ?? options.chunk_tokens);
  }
  if (options.delayMs !== undefined || options.delay_ms !== undefined) {
    payload.delayMs = Number(options.delayMs ?? options.delay_ms);
  }
  if (options.image) payload.image = toBuffer(options.image);
  return payload;
}

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.from(String(value));
}

module.exports = {
  CrowkisGrpcClient,
  loadCrowkisGrpc,
};
