import pino from 'pino';
import { env } from '../config/env.js';

const redactedPaths = [
  'req.headers.authorization', 'req.headers.cookie', 'res.headers.set-cookie',
  'accessToken', 'refreshToken', 'access_token', 'refresh_token',
  'clientSecret', 'client_secret', 'apiKey', '*.apiKey', 'token', 'password', 'secret',
  'DATABASE_URL', 'REDIS_URL', 'TWITCH_CLIENT_SECRET', 'TOKEN_ENCRYPTION_KEY', 'AI_API_KEY',
  '*.DATABASE_URL', '*.REDIS_URL', '*.TWITCH_CLIENT_SECRET', '*.TOKEN_ENCRYPTION_KEY', '*.AI_API_KEY',
  '*.accessToken', '*.refreshToken', '*.access_token', '*.refresh_token', '*.client_secret',
];

export const logger = pino({
  name: env.SERVICE_NAME,
  level: env.LOG_LEVEL,
  base: { service: env.SERVICE_NAME, environment: env.NODE_ENV },
  redact: { paths: redactedPaths, censor: '[REDACTED]' },
  timestamp: pino.stdTimeFunctions.isoTime,
});
