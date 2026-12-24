#!/usr/bin/env node

/**
 * Fill the blank secrets in an env file with random values.
 * Values that are already set are left alone, so it is safe to run again.
 *
 * Usage: node scripts/generate-secrets.js [file]   (default: .env)
 */

const { randomBytes } = require('crypto');
const fs = require('fs');

const file = process.argv[2] || '.env';
const NAMES = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ENCRYPTION_KEY'];

if (!fs.existsSync(file)) {
  console.error(`${file} not found. Copy .env.example to ${file} first.`);
  process.exit(1);
}

let text = fs.readFileSync(file, 'utf8');
for (const name of NAMES) {
  const line = new RegExp(`^${name}=(.*)$`, 'm');
  const current = text.match(line);
  // Blank means nothing, an empty pair of quotes, or only a comment.
  const isBlank = !current || /^\s*(""|'')?\s*(#.*)?$/.test(current[1]);
  if (!isBlank) {
    console.log(`${name}: already set, left unchanged`);
    continue;
  }
  const entry = `${name}="${randomBytes(32).toString('hex')}"`;
  text = current ? text.replace(line, entry) : `${text.replace(/\n?$/, '\n')}${entry}\n`;
  console.log(`${name}: generated`);
}
fs.writeFileSync(file, text, { mode: 0o600 });
