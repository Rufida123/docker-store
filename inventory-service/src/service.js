// Builds the gRPC server: handler wiring, per-call logging, the demo delay,
// and the mapping of thrown errors onto gRPC status codes.
const grpc = require('@grpc/grpc-js');
const { loadDefinition } = require('./proto');
const handlers = require('./handlers');
const { randomUUID } = require('crypto');
const { log } = require('./log');

// Demo setting only: delays every call to show client deadlines in action.
const SIMULATE_DELAY_MS = Number(process.env.SIMULATE_DELAY_MS || 0);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The API sends the correlation ID as gRPC metadata (an HTTP/2 header). An ID
// that does not look harmless is replaced, like in the API.
const CORRELATION_ID = /^[A-Za-z0-9._-]{8,64}$/;

function correlationIdOf(call) {
  const value = call.metadata.get('x-correlation-id')[0];
  return typeof value === 'string' && CORRELATION_ID.test(value) ? value : randomUUID();
}

function unary(name, handler) {
  return async (call, callback) => {
    const startedAt = Date.now();
    const correlationId = correlationIdOf(call);
    let outcome = 'ok';
    let failed = false;
    try {
      if (SIMULATE_DELAY_MS > 0) {
        await sleep(SIMULATE_DELAY_MS);
      }
      const response = await handler(call.request);
      outcome = response.status || 'ok';
      callback(null, response);
    } catch (err) {
      failed = true;
      outcome = `error(${err.code ?? grpc.status.INTERNAL}): ${err.message}`;
      callback({
        code: err.code ?? grpc.status.INTERNAL,
        message: err.code ? err.message : 'internal error',
      });
    } finally {
      log(failed ? 'error' : 'info', `${name} handled`, {
        correlation_id: correlationId,
        method: name,
        outcome,
        duration_ms: Date.now() - startedAt,
      });
    }
  };
}

function buildServer() {
  const definition = loadDefinition();
  const server = new grpc.Server();

  server.addService(definition.Inventory.service, {
    GetStock: unary('GetStock', handlers.getStock),
    ReserveStock: unary('ReserveStock', handlers.reserveStock),
    ReleaseStock: unary('ReleaseStock', handlers.releaseStock),
  });
  server.addService(definition.InventoryAdmin.service, {
    AdjustStock: unary('AdjustStock', handlers.adjustStock),
  });

  return server;
}

module.exports = { buildServer };
