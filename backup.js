'use strict';

const { backup, DB_PATH, db } = require('./database');
const { uploadBackupToS3, isBackupS3Configured } = require('./backup-remote');

(async () => {
  try {
    const file = await backup();
    console.log(`Backup created: ${file}`);
    if (process.argv.includes('--upload') || isBackupS3Configured()) {
      const result = await uploadBackupToS3(file);
      console.log(`Uploaded off-box: s3://${result.bucket}/${result.key} (${result.bytes} bytes)`);
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    db.close();
  }
})();
