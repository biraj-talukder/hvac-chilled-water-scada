require('dotenv').config({ quiet: true });

const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const readline = require('readline');

const db = new Database(process.env.HISTORY_DB_PATH || './history.db');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('developer', 'admin', 'engineer', 'operator', 'viewer')),
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_login INTEGER
  );
`);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = q => new Promise(resolve => rl.question(q, resolve));

// Prompts for a password with the input masked as asterisks, instead of
// echoing it in plaintext to the terminal. Uses raw TTY mode directly
// (readline has no built-in masked-input option) so this needs no new
// dependency added to the project just for this one prompt.
function askPassword(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      // Fallback for non-interactive terminals
      rl.question(promptText, resolve);
      return;
    }

    process.stdout.write(promptText);
    let password = '';

    const onData = (chunk) => {
      const char = chunk.toString('utf8');

      if (char === '\r' || char === '\n') {
        // Restore normal terminal behavior
        process.stdin.setRawMode(false);
        process.stdin.removeListener('data', onData);

        // Make sure stdin is active for the next readline prompt
        process.stdin.resume();

        process.stdout.write('\n');
        resolve(password);

      } else if (char === '\u0003') {
        // Ctrl+C
        process.stdout.write('\n');
        process.exit(130);

      } else if (char === '\u007f' || char === '\b') {
        // Backspace
        if (password.length > 0) {
          password = password.slice(0, -1);
          process.stdout.write('\b \b');
        }

      } else {
        password += char;
        process.stdout.write('*');
      }
    };

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
  });
}

(async () => {
  try {
    const username = (await ask('Username: ')).trim();
    const password = await askPassword('Password: ');
    const role = (await ask('Role (developer/admin/engineer/operator/viewer): ')).trim().toLowerCase();

    if (!username || !password) throw new Error('Username and password are required.');
    if (!['developer', 'admin', 'engineer', 'operator', 'viewer'].includes(role)) throw new Error('Invalid role.');
    if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
      throw new Error('That username already exists.');
    }

    const passwordHash = await bcrypt.hash(password, 12);
    db.prepare(`
      INSERT INTO users (username, password_hash, role, is_active, created_at)
      VALUES (?, ?, ?, 1, ?)
    `).run(username, passwordHash, role, Date.now());

    console.log(`Created ${role} user "${username}".`);
  } catch (err) {
    console.error('Failed:', err.message);
    process.exitCode = 1;
  } finally {
    db.close();
    rl.close();
  }
})();
