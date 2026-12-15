import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { setPasswordAsOperator } from './auth.ts';
import { prepareDatabase } from './bootstrap.ts';
import { SchemaOptInRequired } from './db.ts';
import { isAppError } from './errors.ts';

const username = process.argv[2];
if (!username || process.argv.length > 3) {
  console.error('Usage: node src/password-cli.ts <username>');
  console.error('Pass the new password on stdin. An argument password is refused.');
  process.exit(1);
}

const password = await readPassword();
const dbPath = process.env.DB_PATH ?? path.join(process.cwd(), 'data', 'maintenance.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
let db: ReturnType<typeof prepareDatabase>['db'];
try {
  db = prepareDatabase(dbPath).db;
} catch (error) {
  if (error instanceof SchemaOptInRequired) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
try {
  setPasswordAsOperator(db, username, password);
} catch (error) {
  const message = isAppError(error) ? error.message : 'Password was not changed.';
  console.error(message);
  process.exit(1);
} finally {
  db.close();
}
console.log(`Password updated for ${username}.`);

function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      process.stdin.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')));
      process.stdin.on('error', reject);
    });
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question('New password: ', (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}
