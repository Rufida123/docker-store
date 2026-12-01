// Proof of load distribution and of continuity when an instance stops.
//
//   500 requests under pressure:
//     docker compose --profile perf run --rm -e MODE=burst k6 run /scripts/lb-proof.js
//   Failover (60 s at 25 req/s; run `docker stop laravel_backend_2` meanwhile):
//     docker compose --profile perf run --rm -e MODE=failover k6 run /scripts/lb-proof.js
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://lb/api/v1';
const PATH = __ENV.PROBE_PATH || '/products';
const MODE = __ENV.MODE || 'burst';

const backend1 = new Counter('served_backend1');
const backend2 = new Counter('served_backend2');
const backend3 = new Counter('served_backend3');
const other = new Counter('served_other_or_error');
const counters = { backend1, backend2, backend3 };

export const options = {
  scenarios: {
    main:
      MODE === 'failover'
        ? { executor: 'constant-arrival-rate', rate: 25, timeUnit: '1s', duration: '60s',
            preAllocatedVUs: 50, maxVUs: 100 }
        : { executor: 'shared-iterations', vus: 50, iterations: 500, maxDuration: '2m' },
  },
};

export default function () {
  const res = http.get(`${BASE}${PATH}`);
  const who = res.headers['X-Served-By'];
  (counters[who] || other).add(1);
  check(res, { 'status is 200': (r) => r.status === 200 });
}
