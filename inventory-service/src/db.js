require('./env');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

pool.on('error', (err) => {
  require('./log').log('error', 'Unexpected PostgreSQL error', { error: err.message });
});

module.exports = pool;
