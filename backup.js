'use strict';

const { backup, DB_PATH, db } = require('./database');

(async () => {
  try {
    const file = await backup();
    console.log(`Backup created: ${file}`);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    db.close();
  }
})();
